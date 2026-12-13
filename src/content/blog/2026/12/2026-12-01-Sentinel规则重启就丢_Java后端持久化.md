---
title: Sentinel规则重启就丢_Java后端持久化
date: 2026-12-01 13:28:17
tags: ["Java", "Sentinel", "Nacos", "Spring Boot"]
categories: java
---

# Sentinel规则重启就丢_Java后端持久化

> 大促前一天，你在 Sentinel 控制台里配好限流规则，看着曲线压在阈值下面，安心去睡觉。凌晨发版重启，规则全没了。第二天流量灌进来，接口被打穿，日志里连一条 FlowException 都没有——根本没有规则可触发。问题不在 Sentinel，在规则存在哪儿。dashboard 是遥控器，不是仓库。这篇讲清规则放哪、判断怎么走、代码怎么写，并给一套规则存在 Nacos、能直接跑的完整工程。

## 一、Sentinel 的规则为什么一重启就没了

**Sentinel 的规则默认只存在应用进程的内存里，dashboard 只是遥控器，不是仓库。**

三个现象，看看你中过几个：

- 单机重启后规则清空。发版、扩容、机器迁移，进程换了，规则跟着没。
- 多实例各配各的。三个实例，你在 dashboard 上挨个点，点漏一个，那个实例就是裸奔的。
- dashboard 显示推送成功，线上照样被打穿。dashboard 只知道"我把 JSON 发出去了"，不知道客户端收没收到、资源名对不对。

要理解这件事，先分清三个角色在干什么。

**客户端**，也就是你的 Spring Boot 应用，是真正做限流判断的地方。规则对象放在 `FlowRuleManager` 内部持有的一个 `AtomicReference<List<FlowRule>>` 里，就是一个内存变量。

**dashboard**，是个独立的 Web 控制台。它通过 HTTP 跟客户端通信，看监控数据，也往客户端推规则。

**存储**，默认没有。谁都没有。

默认链路是这样的：dashboard 调客户端的 `/setRules` 接口，客户端收到一段 JSON，反序列化成 `List<FlowRule>`，调用 `updateValue` 写进内存里的 property，`FlowRuleManager` 监听到变化，重新 `loadRules`。整条链路干干净净，没有任何一步碰磁盘。

进程一死，那个 `AtomicReference` 里的东西跟着死。

这不算设计缺陷。Sentinel 从第一天就假设规则属于"配置"，配置该由配置中心管。官方文档里管这事叫**动态规则**，`sentinel-datasource-*` 那一堆包全是干这个的。

我的态度很直接：dashboard 适合看监控、适合临时调一个阈值试试水，不该当生产环境的规则源头。规则一旦配在 dashboard 里，你就在赌不发版、不重启、不扩容。

## 二、限流判断到底发生在哪一步

**每个受保护的调用都会穿过一条由 8 个 Slot 组成的责任链，限流判断只是其中一环。**

搞清楚这条链，你才知道规则挂哪个资源名、不生效时该查哪儿、日志里那些数字是谁统计的。

### 2.1 Slot Chain：一次调用要过八道关

不管是手写 `SphU.entry("createOrder")`，还是加 `@SentinelResource` 注解，最终都会构造一个 `Entry`，交给 `ProcessorSlotChain` 处理。默认链条的顺序固定：

1. `NodeSelectorSlot`：按调用来源建调用树节点
2. `ClusterBuilderSlot`：给资源挂上全局统计节点
3. `LogSlot`：记录被拦截的调用
4. `StatisticSlot`：统计 QPS、线程数、RT、异常数
5. `AuthoritySlot`：黑白名单
6. `SystemSlot`：系统自适应保护，看 CPU、总入口 QPS、总线程数
7. `FlowSlot`：按限流规则判断
8. `DegradeSlot`：按熔断规则判断

任何一环抛 `BlockException`，后面的都不走了。`FlowException` 来自限流，`DegradeException` 来自熔断，`SystemBlockException` 来自系统规则，看异常类型就知道是谁拦的。

注意顺序：**统计在限流前面**。这意味着限流判断用的永远是已经记进去的数据，第一个请求不可能被限。

### 2.2 滑动窗口：QPS 到底怎么数出来的

`StatisticSlot` 底下是一个 `LeapArray`，你可以理解成一条会滚动的时间轮。默认把 1 秒切成 2 个 500ms 的桶，每个桶里放一个 `MetricBucket`，记着通过数、拦截数、成功数、异常数、耗时总和。

判断当前 QPS，就是把当前这一秒内所有还在有效期内的桶里的通过数加起来。桶会滚动、会复用，内存是恒定的，流量再大也不会膨胀。

这套结构带来两个容易忽略的行为：

- `count` 的含义是"每秒多少次"，不是累计次数。你配 100，意思是每秒放 100 个。
- 桶切换的瞬间有边界效应。同一秒内前后两个 500ms 分布不均时，实际通过量会在阈值附近抖一下。压测看到偶尔多放过一两个，不是 bug。

### 2.3 三种流控行为，压测时差别很大

`controlBehavior` 决定超阈值之后怎么办：

- `0` 直接拒绝，默认值。最快，超了立刻抛 `FlowException`。
- `1` 预热 WarmUp。系统冷启动时，阈值从 `count / 3` 在预热时间内慢慢爬升到 `count`，防止刚启动缓存还没热就被打满。秒杀开场前那几分钟，这个很值。
- `2` 匀速排队。请求排队，按固定间隔放行，`maxQueueingTimeMs` 是最长等待时间。适合削峰，不适合对延迟敏感的接口——用户等 3 秒拿到的页面，跟报错没区别。

`grade` 决定拿什么当阈值：

- `1` QPS，保护入口流量。
- `0` 线程数，保护自身资源。接口调下游卡住时，线程会堆积，QPS 可能只有个位数，线程池却已经满了。这种场景 QPS 限流完全看不出来，只能靠线程数。

### 2.4 规则从 Nacos 走进内存的最后一公里

动态数据源只干一件事：把外部存储里的字符串，变成规则对象列表，塞进 `SentinelProperty`。

`NacosDataSource` 在构造时做两件事：注册 Nacos 的 `Listener` 盯着某个 dataId，同时同步拉一次初始值。之后 Nacos 上的配置一改，回调 `receiveConfigInfo`，走 `Converter` 转成 `List<FlowRule>`，再调 `updateValue`。

`FlowRuleManager` 内部的 `FlowPropertyListener` 收到新列表，做校验、排序、去重，最后整体替换掉那个引用。

一旦这条链接上，规则的生命周期就跟进程脱钩了。应用重启时，`@PostConstruct` 里注册数据源，构造函数里那次同步拉取会在第一个请求进来之前把规则装好。

## 三、实战：把规则搬进 Nacos 的完整工程

**这套工程只做一件事：启动时从 Nacos 拉规则，运行中跟着 Nacos 变，重启不丢。**

两个接口：下单接口按 QPS 限流，详情接口既限流又配熔断。规则全部来自 Nacos，代码里一条硬编码的规则都没有。

### 3.1 依赖

```xml
<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 https://maven.apache.org/xsd/maven-4.0.0.xsd">
    <modelVersion>4.0.0</modelVersion>

    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.2.0</version>
        <relativePath/>
    </parent>

    <groupId>com.example</groupId>
    <artifactId>sentinel-nacos-demo</artifactId>
    <version>1.0.0</version>
    <name>sentinel-nacos-demo</name>
    <description>Sentinel rules persisted in Nacos</description>

    <properties>
        <java.version>21</java.version>
        <sentinel.version>1.8.10</sentinel.version>
        <fastjson2.version>2.0.66</fastjson2.version>
    </properties>

    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-web</artifactId>
            <version>4.2.0</version>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-aop</artifactId>
            <version>4.2.0</version>
        </dependency>
        <dependency>
            <groupId>com.alibaba.csp</groupId>
            <artifactId>sentinel-core</artifactId>
            <version>1.8.10</version>
        </dependency>
        <dependency>
            <groupId>com.alibaba.csp</groupId>
            <artifactId>sentinel-annotation-aspectj</artifactId>
            <version>1.8.10</version>
        </dependency>
        <dependency>
            <groupId>com.alibaba.csp</groupId>
            <artifactId>sentinel-datasource-nacos</artifactId>
            <version>1.8.10</version>
        </dependency>
        <dependency>
            <groupId>com.alibaba.csp</groupId>
            <artifactId>sentinel-transport-simple-http</artifactId>
            <version>1.8.10</version>
        </dependency>
        <dependency>
            <groupId>com.alibaba.fastjson2</groupId>
            <artifactId>fastjson2</artifactId>
            <version>2.0.66</version>
        </dependency>
    </dependencies>

    <build>
        <plugins>
            <plugin>
                <groupId>org.springframework.boot</groupId>
                <artifactId>spring-boot-maven-plugin</artifactId>
                <version>4.2.0</version>
            </plugin>
        </plugins>
    </build>
</project>
```

每个依赖的作用别混：

- `sentinel-core`：内核。Slot Chain、规则管理器、滑动窗口全在这里。
- `sentinel-annotation-aspectj`：让 `@SentinelResource` 生效，底层是 AspectJ 切面。
- `sentinel-datasource-nacos`：动态数据源，自带 nacos-client，不用额外引。
- `sentinel-transport-simple-http`：跟 dashboard 通信的 HTTP 通道。不接 dashboard 可以不引，但排查问题时它很有用。
- `fastjson2`：把 Nacos 里的 JSON 反序列化成规则对象。

### 3.2 启动类

```java
package com.example.sentineldemo;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class SentinelNacosDemoApplication {

    public static void main(String[] args) {
        SpringApplication.run(SentinelNacosDemoApplication.class, args);
    }
}
```

没什么可讲的，标准启动类。注意别加 `@EnableAspectJAutoProxy`，Spring Boot 的 AOP 自动配置已经处理了，多此一举反而可能让人以为必须手动开。

### 3.3 配置类：注册切面，接上 Nacos

```java
package com.example.sentineldemo.config;

import com.alibaba.csp.sentinel.annotation.aspectj.SentinelResourceAspect;
import com.alibaba.csp.sentinel.datasource.ReadableDataSource;
import com.alibaba.csp.sentinel.datasource.nacos.NacosDataSource;
import com.alibaba.csp.sentinel.slots.block.degrade.DegradeRule;
import com.alibaba.csp.sentinel.slots.block.degrade.DegradeRuleManager;
import com.alibaba.csp.sentinel.slots.block.flow.FlowRule;
import com.alibaba.csp.sentinel.slots.block.flow.FlowRuleManager;
import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.TypeReference;
import jakarta.annotation.PostConstruct;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

import java.util.List;
import java.util.Properties;

@Configuration
public class SentinelRuleConfig {

    private static final String GROUP_ID = "SENTINEL_GROUP";
    private static final String FLOW_DATA_ID = "sentinel-flow-rules";
    private static final String DEGRADE_DATA_ID = "sentinel-degrade-rules";

    @Value("${sentinel.nacos.server-addr}")
    private String serverAddr;

    @Value("${sentinel.nacos.namespace:public}")
    private String namespace;

    @Bean
    public SentinelResourceAspect sentinelResourceAspect() {
        return new SentinelResourceAspect();
    }

    @PostConstruct
    public void initRules() {
        Properties properties = new Properties();
        properties.put("serverAddr", serverAddr);
        properties.put("namespace", namespace);

        ReadableDataSource<String, List<FlowRule>> flowDataSource = new NacosDataSource<>(
                properties,
                GROUP_ID,
                FLOW_DATA_ID,
                source -> JSON.parseObject(source, new TypeReference<List<FlowRule>>() {
                }));
        FlowRuleManager.register2Property(flowDataSource.getProperty());

        ReadableDataSource<String, List<DegradeRule>> degradeDataSource = new NacosDataSource<>(
                properties,
                GROUP_ID,
                DEGRADE_DATA_ID,
                source -> JSON.parseObject(source, new TypeReference<List<DegradeRule>>() {
                }));
        DegradeRuleManager.register2Property(degradeDataSource.getProperty());
    }
}
```

几个关键点，逐个说：

`SentinelResourceAspect` 必须注册成 Bean。没有它，`@SentinelResource` 就是个普通注解，一个字节的限流逻辑都不会执行。这是新手最常掉的第一坑。

`properties` 里的 key 直接传给 Nacos 的 `ConfigService`，所以要用 Nacos 自己的名字：`serverAddr`、`namespace`。写 `server-addr` 是不认的。

`register2Property` 是"绑定数据源"，不是"加载一次规则"。绑定之后，数据源里每次变化都会推给规则管理器。如果你用 `loadRules`，那就是一次性动作，改配置必须重启。

`Converter` 那个 lambda 里用 `TypeReference` 保住了泛型，不然反序列化出来是 `List<JSONObject>`，赋值时能过编译，运行时字段全丢，规则一条都不生效。

`@PostConstruct` 的时机在 Web 容器启动之前，所以第一个请求进来时规则已经就位，不存在"刚启动那几秒裸奔"的问题。

### 3.4 业务接口

```java
package com.example.sentineldemo.controller;

import com.alibaba.csp.sentinel.annotation.SentinelResource;
import com.alibaba.csp.sentinel.slots.block.BlockException;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;

@RestController
@RequestMapping("/order")
public class OrderController {

    private final AtomicInteger seq = new AtomicInteger();

    @PostMapping("/create")
    @SentinelResource(value = "createOrder", blockHandler = "createOrderBlocked", fallback = "createOrderFallback")
    public Map<String, Object> create(@RequestBody Map<String, Object> body) {
        int id = seq.incrementAndGet();
        return Map.of("orderId", "SO" + id, "sku", body.get("sku"), "status", "CREATED");
    }

    public Map<String, Object> createOrderBlocked(Map<String, Object> body, BlockException ex) {
        return Map.of(
                "code", 429,
                "message", "当前下单人数太多，请稍后再试",
                "rule", ex.getClass().getSimpleName());
    }

    public Map<String, Object> createOrderFallback(Map<String, Object> body, Throwable t) {
        return Map.of(
                "code", 500,
                "message", "下单失败，已记录",
                "error", t.getClass().getSimpleName());
    }

    @GetMapping("/detail/{orderId}")
    @SentinelResource(value = "orderDetail", blockHandler = "detailBlocked", fallback = "detailFallback")
    public Map<String, Object> detail(@PathVariable String orderId) {
        if (orderId.startsWith("slow")) {
            sleep(800);
        }
        return Map.of("orderId", orderId, "status", "PAID", "amount", 199.00);
    }

    public Map<String, Object> detailBlocked(String orderId, BlockException ex) {
        return Map.of(
                "code", 429,
                "message", "查询过于频繁或服务已熔断",
                "rule", ex.getClass().getSimpleName());
    }

    public Map<String, Object> detailFallback(String orderId, Throwable t) {
        return Map.of(
                "code", 500,
                "message", "订单查询失败",
                "error", t.getClass().getSimpleName());
    }

    private void sleep(long millis) {
        try {
            Thread.sleep(millis);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }
}
```

`blockHandler` 和 `fallback` 分工别搞反：

- `blockHandler` 只接 `BlockException`，也就是"被规则拦下"。方法签名 = 原方法参数 + 最后一个 `BlockException` 参数，返回值类型必须跟原方法一致。
- `fallback` 接业务异常，也就是方法体里抛出来的 `RuntimeException`。签名 = 原方法参数 + 可选的 `Throwable` 尾参。

两个都可以不写。不写的话 `BlockException` 会往外抛，那时候就必须靠全局异常处理器接住，否则用户看到的是 500。

`sleep(800)` 是故意做的慢接口，用来触发熔断。真实项目里这就是一次远程调用或者复杂查询。

### 3.5 配置文件

```yaml
server:
  port: 8081

spring:
  application:
    name: order-service

sentinel:
  nacos:
    server-addr: 127.0.0.1:8848
    namespace: public
```

就这几行。dashboard 的连接参数走 JVM 参数，因为 Sentinel 的 transport 模块在类加载早期就读系统属性，写在 yml 里它看不到。

启动命令：

```bash
java -Dcsp.sentinel.dashboard.server=127.0.0.1:8858 \
     -Dproject.name=order-service \
     -jar target/sentinel-nacos-demo-1.0.0.jar
```

`project.name` 是 dashboard 上显示的应用名，不设的话会显示一串机器名端口，多实例时根本分不清谁是谁。

### 3.6 Nacos 里放什么

在 Nacos 控制台新建两个配置，Group 都填 `SENTINEL_GROUP`，格式选 JSON。

`sentinel-flow-rules`，限流规则：

```json
[
  {
    "resource": "createOrder",
    "limitApp": "default",
    "grade": 1,
    "count": 5,
    "strategy": 0,
    "controlBehavior": 0,
    "clusterMode": false
  },
  {
    "resource": "orderDetail",
    "limitApp": "default",
    "grade": 0,
    "count": 20,
    "strategy": 0,
    "controlBehavior": 0,
    "clusterMode": false
  }
]
```

第一条：`createOrder` 每秒最多 5 次，超了直接拒。第二条：`orderDetail` 并发线程数最多 20，超了直接拒。

`sentinel-degrade-rules`，熔断规则：

```json
[
  {
    "resource": "orderDetail",
    "grade": 0,
    "count": 500,
    "timeWindow": 10,
    "minRequestAmount": 10,
    "statIntervalMs": 10000,
    "slowRatioThreshold": 0.5
  }
]
```

这段意思是：10 秒统计窗口内，请求数超过 10 个且慢调用（超过 500ms）比例高于 50%，就熔断 10 秒。熔断期间所有请求直接走 `blockHandler`。

`grade` 的取值别记混：限流里 `0` 是线程数、`1` 是 QPS；熔断里 `0` 是慢调用比例、`1` 是异常比例、`2` 是异常数。同一个字段名，两套语义，这坑很多人踩。

### 3.7 跑起来看效果

先起一个单机 Nacos，再起应用：

```bash
docker run -d --name nacos -p 8848:8848 -e MODE=standalone nacos/nacos-server
```

然后打 10 次下单接口：

```bash
for i in $(seq 1 10); do
  curl -s -o /dev/null -w "%{http_code} " -X POST http://localhost:8081/order/create \
       -H "Content-Type: application/json" -d '{"sku":"A1001"}'
done
```

输出会是这样：

```text
200 200 200 200 200 200 200 200 200 200
```

全是 200？对，因为 `blockHandler` 返回的是正常响应体，HTTP 状态码还是 200，只是 body 里 `code` 变成 429 了。想看被拦的响应体，去掉 `-o /dev/null` 再打几次：

```bash
curl -s -X POST http://localhost:8081/order/create -H "Content-Type: application/json" -d '{"sku":"A1001"}'
```

```json
{"code":429,"message":"当前下单人数太多，请稍后再试","rule":"FlowException"}
```

现在去 Nacos 把 `count` 从 5 改成 50，保存。不用重启，再打一轮，通过数立刻变多。这就是动态数据源在干活。

想看熔断，先并发打 `orderDetail`：

```bash
for i in $(seq 1 30); do curl -s "http://localhost:8081/order/detail/slow-$i" & done; wait
```

慢调用比例一上去，10 秒内会看到 `rule` 变成 `DegradeException`，说明熔断器打开了。

## 四、四个真实故障，踩中一个规则就白配

**规则不生效，九成不是 Sentinel 的问题，是资源名、切面、数据源这三处对不上。**

### 4.1 blockHandler 写了，就是不进

现象：日志里能看到 `FlowException` 堆栈，但 `blockHandler` 方法从来没被调用过。

三个原因，按顺序查：

1. 方法签名不对。参数列表必须跟原方法一模一样，最后多一个 `BlockException`。少一个参数、或者写成 `Exception`，都不会匹配。返回值类型也得一致。
2. 同一个类里自调用。`this.create()` 走的是原始对象，不经过代理，切面根本不生效。要么把方法拆到另一个 Bean，要么注入自己的代理对象。
3. `SentinelResourceAspect` 没注册成 Bean。`@SentinelResource` 就成了摆设，连统计都不会有。

第三种最容易漏，尤其自己写过 `@Configuration` 又忘了加那个 `@Bean` 的时候。

### 4.2 规则推下去了，就是不拦

现象：Nacos 里配置明明在，dashboard 的"规则"页也能看到，接口该过还是过。

查三个地方：

- **资源名**。注解上 `value` 写的是 `createOrder`，Nacos 里写成 `/order/create`，两者对不上，规则挂在一个永远不会有流量的资源上。这是最高频的错误。
- **groupId 和 dataId**。代码里 `SENTINEL_GROUP` + `sentinel-flow-rules`，Nacos 里建在了 `DEFAULT_GROUP`，数据源监听的是一个不存在的配置，启动日志里只有一行 `initial config is null`，很容易被忽略。
- **JSON 字段名**。`grade` 写成 `gradeType`、`count` 写成 `threshold`，反序列化时字段被静默丢弃，规则对象里全是默认值 0。`count` 是 0 意味着每秒放 0 个，看起来像"全拦"；如果 `grade` 丢了，默认按线程数判断，看起来又像"不拦"。这类问题只能靠打印规则排查。

排查手段很土但有效：在启动后加一行日志，把 `FlowRuleManager.getRules()` 打出来，看看规则到底长什么样。

### 4.3 拦是拦住了，用户看到 500

现象：接口返回 500，堆栈里是 `FlowException`。

原因：没写 `blockHandler`，也没写全局异常处理，`BlockException` 一路抛到 Spring MVC，被默认异常处理器当成服务端错误。

两种修法，选一种：

**用全局异常处理器统一接管**，适合多个接口要保持一致返回格式的场景：

```java
package com.example.sentineldemo.config;

import com.alibaba.csp.sentinel.slots.block.BlockException;
import com.alibaba.csp.sentinel.slots.block.degrade.DegradeException;
import com.alibaba.csp.sentinel.slots.block.flow.FlowException;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;

import java.util.Map;

@RestControllerAdvice
public class SentinelBlockExceptionHandler {

    @ExceptionHandler(BlockException.class)
    public ResponseEntity<Map<String, Object>> handleBlock(BlockException ex) {
        HttpStatus status = (ex instanceof DegradeException)
                ? HttpStatus.SERVICE_UNAVAILABLE
                : HttpStatus.TOO_MANY_REQUESTS;
        String reason;
        if (ex instanceof FlowException) {
            reason = "触发限流";
        } else if (ex instanceof DegradeException) {
            reason = "触发熔断";
        } else {
            reason = "被系统规则拦截";
        }
        return ResponseEntity.status(status).body(Map.of("code", status.value(), "message", reason));
    }
}
```

这样客户端拿到的是真正的 429 或 503，负载均衡和重试逻辑才能正确判断该不该换实例。

注意：这个处理器只有在方法上没有 `blockHandler` 时才会被触发。两者同时存在，`blockHandler` 优先。

**另一种修法**是让 `blockHandler` 直接返回 `ResponseEntity`，把状态码带上。效果一样，但每个方法都要改，接口多了很啰嗦。

### 4.4 dashboard 改的规则，一会儿又变回去了

现象：在 dashboard 上把阈值从 5 调到 100，生效了。过几分钟收到告警说又被限流了。

原因：dashboard 推的规则只进内存，而 Nacos 数据源仍然是规则的权威来源。只要 Nacos 那边有任何一次变更（哪怕只是有人点了一下发布），或者应用重启，内存就被 Nacos 的值覆盖。

这不是 bug，是两套写入路径打架。

处理方式只有两个，别想着"两个都用"：

- **生产环境把 dashboard 设成只读**，规则变更走 Nacos 的发布流程，有 diff、有审批、有回滚。
- **改 dashboard 的推送逻辑**，让它写 Nacos 而不是写客户端。官方仓库里 `test` 目录下有改造示例，需要自己编译。

我推荐第一种。限流规则是线上稳定性的开关，改它就该留痕。

## 五、Sentinel、Resilience4j 和网关限流怎么选

**限流不是选一个组件就完事，入口粗筛和业务细控本来就该分两层。**

| 方案 | 跑在哪 | 规则存哪 | 适合什么 |
| --- | --- | --- | --- |
| Sentinel | 应用内 SDK 或网关 | 需要接配置中心 | 需要限流 + 熔断 + 系统保护，规则要动态调整 |
| Resilience4j | 应用内，函数式 API | 代码或配置文件 | 只要熔断、重试、隔离，功能轻量 |
| Gateway 的 RequestRateLimiter | 网关层 | Redis | 入口总量控制，按 IP 或用户维度粗筛 |
| Nginx / APISIX | 接入层 | 各自配置文件 | 挡明显的恶意流量和爬虫 |

我的用法是分层的：Nginx 挡掉明显异常的来源，网关按 IP 和用户做粗粒度限流，到了业务应用里再用 Sentinel 做接口级和依赖级的细控。

Sentinel 的代价是要自己接配置中心，还要维护 dashboard。如果你的服务只有三五个接口、QPS 几千，Resilience4j 写几个注解就够了，别为了"体系完整"上一套重的。

反过来，接口多、依赖杂、要按热点参数或调用链限流，Sentinel 的 Slot 链和规则模型确实更顺。

Resilience4j 和 Sentinel 都别指望它们解决"集群总量"问题。单机阈值 × 实例数，扩容之后总阈值会自动变大，这个账要自己算清楚。要精确的集群总量，得上集群流控，代价是多一个 token server。

## 六、写在最后

规则不是代码，是配置。配置就得有唯一的源头，有版本，有回滚。

Sentinel 把规则放在内存里，是因为它假设你会接配置中心；你没接，它就只能裸奔。dashboard 那些看起来很方便的手工配置，本质上是给调试用的临时手段，别让它变成生产流程。

落地就三步：Nacos 里建两个配置，配置类里注册数据源，业务方法上加注解。改完之后，发版不再清空阈值，扩容不再漏配实例，调阈值不用重启——这才是限流该有的样子。

## 参考资料

- [Sentinel 官方文档 · 介绍](https://sentinelguard.io/zh-cn/docs/introduction.html)
- [Sentinel 官方文档 · 动态规则扩展](https://sentinelguard.io/zh-cn/docs/dynamic-rule-configuration.html)
- [Sentinel 官方文档 · 流量控制](https://sentinelguard.io/zh-cn/docs/flow-control.html)
- [Sentinel 官方文档 · 熔断降级](https://sentinelguard.io/zh-cn/docs/circuit-breaking.html)
- [Nacos 官方文档 · 什么是 Nacos](https://nacos.io/docs/latest/what-is-nacos/)
- [Sentinel GitHub 仓库](https://github.com/alibaba/Sentinel)

文 / 会编程的吕洞宾
