---
title: Consul服务发现总掉实例_Java后端查4处
date: 2026-12-05 16:55:24
tags: ["Java", "Consul", "Spring Cloud"]
categories: java
---

# Consul服务发现总掉实例_Java后端查4处

> 周五下午，运维在群里喊：订单服务三个实例进程都活着，网关却开始吐 503。登上 Consul 一看，两个实例标着 critical，第三个正在 critical 倒计时。健康检查本来该保护服务，结果把服务干掉了。这篇把注册、健康检查、摘实例这条链路拆开讲，给一份能直接跑的 Spring Boot 工程，再列出四个最容易把实例搞掉的坑。

## 一、Consul 摘掉一个实例，到底发生了什么

Consul 把实例从可用列表里摘掉，只有两种可能：健康检查没过，或者服务被主动反注册。线上所谓「莫名掉实例」，九成是第一种。

先把三个角色分清楚。Consul 的进程叫 agent，每台机器上跑一个，负责本机的服务注册和健康检查；多台 agent 组成 server 集群，用 Raft 协议把服务目录同步成一份；应用启动时并不直接连 server，而是把名片交给本机 agent。

一次注册大概是这样：应用启动，Spring Cloud Consul 的客户端向 `127.0.0.1:8500/v1/agent/service/register` 发一个 POST，body 里有服务名、IP、端口、标签、元数据和一份健康检查定义。agent 把这条记录放进自己的服务表，再同步给 server 集群。

注意一个细节：**Consul 认的是 instance-id，不是 IP 加端口**。同一个 instance-id 注册两次，后一次会覆盖前一次，不会出现两个实例。多实例部署时 id 必须带端口或者随机后缀，否则你以为起了三个，Consul 里只有一个。

健康检查是 agent 按定义定期执行的。结果只有三种状态：PASSING、WARNING、CRITICAL。调用方查服务列表时带上 `?passing`，拿到的是 PASSING 的子集。所谓「实例被摘」，准确说法是：服务记录还在，只是不再出现在这个子集里。

还有个容易误解的点：Consul 不是 ping 通端口就算健康。HTTP 检查看状态码，2xx 算 PASSING，429 算 WARNING，其他都算 CRITICAL。所以一个返回 500 的应用，在 Consul 眼里和进程挂了没区别。

## 二、健康检查的真相：三个时间参数决定生死

实例被摘得快不快、摘得对不对，全看检查类型和几个时间参数怎么配。

### 三种检查，适用面完全不同

| 检查类型 | 谁来判断 | 适合什么 | 常见误用 |
| --- | --- | --- | --- |
| HTTP | agent 定时请求一个 URL | 有 Web 端口的应用，最常用 | URL 指向聚合健康检查，一个依赖挂了全体阵亡 |
| TTL | 应用自己定时上报 | 应用最清楚自己状态，比如消费线程卡死 | 忘了续约，实例定期被摘 |
| TCP | 只探端口通不通 | 临时排查 | 当正式检查用，进程假死照样 PASSING |

HTTP 检查是最常见的，也是坑最多的。它的三个参数分别是：

- `interval`：多久探一次。默认 10 秒，配太大会让摘除变慢，配太小会给应用加无谓压力。
- `timeout`：单次请求多久算失败。它必须小于 interval，不然上一轮还没结束下一轮就开始了。
- `deregister_critical_service_after`：变成 CRITICAL 之后再等多久，把服务从目录里彻底删掉。Consul 要求这个值不低于 60 秒。

这三个参数决定了一个窗口：从应用真正不健康，到调用方彻底看不到它，中间最长是 interval 加 timeout，再加 critical 等待时间。窗口越短，故障扩散越快；窗口越长，脏实例留得越久。没有标准答案，得按业务能忍受的脏读时间来定。

### 为什么一次抖动就能摘掉实例

Consul 的 HTTP 检查默认一次失败就翻成 CRITICAL。网络抖一下、Full GC 卡了两秒、数据库连接池瞬时超时，都可能让这一次探测失败。

Consul 的服务定义里还支持 `failures_before_critical` 和 `success_before_passing`，可以要求连续失败几次才翻状态。这两个字段写在注册的 JSON 里，Spring Cloud Consul 的属性没有对应开关，需要自己拼注册请求或者用服务定义文件。生产环境值得加上，尤其是实例少、流量集中的服务。

### Actuator 的聚合健康检查是最大的雷

Spring Cloud Consul 默认把检查地址指向 `/actuator/health`。这个端点返回的是**聚合结果**：数据库、Redis、磁盘、消息队列，任何一个 DOWN，整体就是 DOWN。

于是出现过这样的现场：Redis 集群主从切换，抖动四十秒，所有订单服务的 `/actuator/health` 一起返回 503，Consul 把全部实例摘光。Redis 恢复了，但实例要等健康检查重新变 PASSING 才回得来，这中间整站下单失败。

根因不是 Consul 太敏感，是把「依赖健康」和「我自己能不能干活」混成了一个信号。依赖挂了应该降级，不是让整个实例退出服务发现。

正确的做法是给 Consul 单独开一个健康组，只包含 `ping` 这个永远反映进程活着的指标：

```yaml
management:
  endpoint:
    health:
      group:
        consul:
          include: ping
```

然后把 Consul 的检查路径改成 `/actuator/health/consul`。这个端点只在进程活着时返回 UP，数据库挂了它照样 UP，流量继续进来，由业务代码决定怎么降级。

### 反注册发生的时机，决定停机时会不会 502

`spring.cloud.consul.discovery.deregister=true` 是默认值，容器关闭时会去反注册。但 Spring Cloud Consul 的反注册挂在容器的生命周期回调上，执行顺序在 Web 容器停止接受新连接之后。也就是说，进程已经不再接客了，Consul 目录里它还是 PASSING，负载均衡照样往这里送请求。

优雅停机只能保证已建立的连接处理完，挡不住新连接被路由过来。这个问题在 Kubernetes 里尤其明显，解法是在 preStop 钩子里先调 Consul 接口反注册，睡几秒等调用方刷新实例列表，再让容器收到 SIGTERM。

## 三、实战：一个能跑的服务提供者和调用方

下面这份工程分两个应用：`order-service` 注册到 Consul 并提供接口，`bff` 不注册、只做调用方，顺带演示按元数据做灰度路由。本地先起一个 dev 模式的 Consul：

```bash
consul agent -dev -client=0.0.0.0 -ui
```

UI 在 8500 端口，HTTP API 也在 8500。dev 模式数据不落盘，只适合本地。

### 服务提供者：pom.xml

下面这三个依赖要选同一条发布线的版本，别单拎一个升级。

```xml
<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 https://maven.apache.org/xsd/maven-4.0.0.xsd">
    <modelVersion>4.0.0</modelVersion>

    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.0.10</version>
        <relativePath/>
    </parent>

    <groupId>com.example</groupId>
    <artifactId>order-service</artifactId>
    <version>1.0.0</version>
    <name>order-service</name>

    <properties>
        <java.version>21</java.version>
        <spring-cloud.version>2025.1.5</spring-cloud.version>
    </properties>

    <dependencyManagement>
        <dependencies>
            <dependency>
                <groupId>org.springframework.cloud</groupId>
                <artifactId>spring-cloud-dependencies</artifactId>
                <version>${spring-cloud.version}</version>
                <type>pom</type>
                <scope>import</scope>
            </dependency>
        </dependencies>
    </dependencyManagement>

    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-web</artifactId>
            <version>4.0.10</version>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-actuator</artifactId>
            <version>4.0.10</version>
        </dependency>
        <dependency>
            <groupId>org.springframework.cloud</groupId>
            <artifactId>spring-cloud-starter-consul-discovery</artifactId>
            <version>5.0.5</version>
        </dependency>
    </dependencies>

    <build>
        <plugins>
            <plugin>
                <groupId>org.springframework.boot</groupId>
                <artifactId>spring-boot-maven-plugin</artifactId>
                <version>4.0.10</version>
            </plugin>
        </plugins>
    </build>
</project>
```

`spring-boot-starter-actuator` 不能省。Consul 默认探 `/actuator/health`，没有这个依赖就是 404，实例永远 CRITICAL。

### 服务提供者：application.yml

```yaml
server:
  port: 8081
  shutdown: graceful

spring:
  application:
    name: order-service
  lifecycle:
    timeout-per-shutdown-phase: 30s
  cloud:
    inetutils:
      preferred-networks:
        - 10.0.
    consul:
      host: 127.0.0.1
      port: 8500
      discovery:
        service-name: ${spring.application.name}
        prefer-ip-address: true
        instance-id: ${spring.application.name}-${spring.cloud.client.ip-address}-${server.port}
        health-check-path: /actuator/health/consul
        health-check-interval: 5s
        health-check-timeout: 3s
        health-check-critical-timeout: 90s
        deregister: true
        metadata:
          version: v1
          zone: shanghai-a

management:
  endpoints:
    web:
      exposure:
        include: health,info
  endpoint:
    health:
      probes:
        enabled: true
      group:
        consul:
          include: ping
```

几个关键项逐个说明：

- `preferred-networks` 指定用哪张网卡的地址注册。机器上装了 Docker 时，不加这行很可能把 `172.17.0.1` 注册上去，调用方永远连不通。
- `instance-id` 必须唯一。带上 IP 和端口，同一台机器起三个实例才不会互相覆盖。
- `health-check-critical-timeout` 对应 Consul 的 `deregister_critical_service_after`，写 90 秒是为了不跟 Consul 的 60 秒下限打架。
- `metadata` 会原样进 Consul，调用方靠它做灰度。
- `shutdown: graceful` 配合 30 秒超时，让停机时手里的请求跑完。

### 服务提供者：启动类和接口

```java
package com.example.order;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class OrderApplication {

    public static void main(String[] args) {
        SpringApplication.run(OrderApplication.class, args);
    }
}
```

```java
package com.example.order.web;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

import java.util.LinkedHashMap;
import java.util.Map;

@RestController
public class OrderController {

    @Value("${server.port}")
    private int port;

    @Value("${spring.cloud.consul.discovery.metadata.version:v1}")
    private String version;

    @GetMapping("/orders/{id}")
    public Map<String, Object> getOrder(@PathVariable Long id) {
        Map<String, Object> order = new LinkedHashMap<>();
        order.put("id", id);
        order.put("amount", 99.00);
        order.put("servedBy", port);
        order.put("version", version);
        return order;
    }
}
```

接口把端口和版本一起返回，后面验证灰度路由时一眼就能看出请求落到了哪个实例。

### 调用方：pom.xml

调用方比提供者多一个 LoadBalancer，少了注册这件事。pom 是完整的，可以直接用：

```xml
<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 https://maven.apache.org/xsd/maven-4.0.0.xsd">
    <modelVersion>4.0.0</modelVersion>

    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.0.10</version>
        <relativePath/>
    </parent>

    <groupId>com.example</groupId>
    <artifactId>bff</artifactId>
    <version>1.0.0</version>
    <name>bff</name>

    <properties>
        <java.version>21</java.version>
        <spring-cloud.version>2025.1.5</spring-cloud.version>
    </properties>

    <dependencyManagement>
        <dependencies>
            <dependency>
                <groupId>org.springframework.cloud</groupId>
                <artifactId>spring-cloud-dependencies</artifactId>
                <version>${spring-cloud.version}</version>
                <type>pom</type>
                <scope>import</scope>
            </dependency>
        </dependencies>
    </dependencyManagement>

    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-web</artifactId>
            <version>4.0.10</version>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-actuator</artifactId>
            <version>4.0.10</version>
        </dependency>
        <dependency>
            <groupId>org.springframework.cloud</groupId>
            <artifactId>spring-cloud-starter-consul-discovery</artifactId>
            <version>5.0.5</version>
        </dependency>
        <dependency>
            <groupId>org.springframework.cloud</groupId>
            <artifactId>spring-cloud-starter-loadbalancer</artifactId>
            <version>5.0.5</version>
        </dependency>
    </dependencies>

    <build>
        <plugins>
            <plugin>
                <groupId>org.springframework.boot</groupId>
                <artifactId>spring-boot-maven-plugin</artifactId>
                <version>4.0.10</version>
            </plugin>
        </plugins>
    </build>
</project>
```

### 调用方：配置、启动类、按元数据灰度

```yaml
server:
  port: 8082

spring:
  application:
    name: bff
  cloud:
    consul:
      host: 127.0.0.1
      port: 8500
      discovery:
        register: false

gray:
  version: v1
```

`register: false` 让调用方自己不进服务发现，它是入口层，不需要被别人调用。`gray.version` 是灰度开关，想全量就删掉这行。

```java
package com.example.bff;

import com.example.bff.lb.VersionLoadBalancerConfiguration;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.cloud.client.loadbalancer.LoadBalanced;
import org.springframework.cloud.loadbalancer.annotation.LoadBalancerClient;
import org.springframework.context.annotation.Bean;
import org.springframework.web.client.RestClient;

@SpringBootApplication
@LoadBalancerClient(name = "order-service", configuration = VersionLoadBalancerConfiguration.class)
public class BffApplication {

    public static void main(String[] args) {
        SpringApplication.run(BffApplication.class, args);
    }

    @Bean
    @LoadBalanced
    public RestClient.Builder loadBalancedRestClientBuilder() {
        return RestClient.builder();
    }
}
```

`@LoadBalanced` 给 RestClient 装上拦截器，把 `http://order-service` 这种服务名解析成真实实例地址。`@LoadBalancerClient` 把自定义的实例过滤器只绑到 order-service 上，不影响别的服务。

```java
package com.example.bff.web;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.client.RestClient;

@RestController
public class OrderProxyController {

    private final RestClient restClient;

    public OrderProxyController(RestClient.Builder builder) {
        this.restClient = builder.baseUrl("http://order-service").build();
    }

    @GetMapping("/proxy/orders/{id}")
    public String getOrder(@PathVariable Long id) {
        return restClient.get()
                .uri("/orders/{id}", id)
                .retrieve()
                .body(String.class);
    }
}
```

灰度过滤器做三件事：拿到 Consul 给的实例列表，按 `version` 元数据过滤，过滤空了就退回全量。最后这一步很重要，否则灰度实例全挂时会把调用方一起拖死。

```java
package com.example.bff.lb;

import org.springframework.cloud.client.ServiceInstance;
import org.springframework.cloud.loadbalancer.core.DelegatingServiceInstanceListSupplier;
import org.springframework.cloud.loadbalancer.core.ServiceInstanceListSupplier;
import reactor.core.publisher.Flux;

import java.util.List;

public class VersionInstanceListSupplier extends DelegatingServiceInstanceListSupplier {

    private final String version;

    public VersionInstanceListSupplier(ServiceInstanceListSupplier delegate, String version) {
        super(delegate);
        this.version = version;
    }

    @Override
    public Flux<List<ServiceInstance>> get() {
        return getDelegate().get().map(instances -> {
            List<ServiceInstance> matched = instances.stream()
                    .filter(instance -> version.equals(instance.getMetadata().get("version")))
                    .toList();
            return matched.isEmpty() ? instances : matched;
        });
    }
}
```

```java
package com.example.bff.lb;

import org.springframework.cloud.loadbalancer.core.ServiceInstanceListSupplier;
import org.springframework.context.ConfigurableApplicationContext;
import org.springframework.context.annotation.Bean;

public class VersionLoadBalancerConfiguration {

    @Bean
    public ServiceInstanceListSupplier serviceInstanceListSupplier(ConfigurableApplicationContext context) {
        ServiceInstanceListSupplier delegate = ServiceInstanceListSupplier.builder()
                .withDiscoveryClient()
                .withCaching()
                .build(context);
        String version = context.getEnvironment().getProperty("gray.version", "v1");
        return new VersionInstanceListSupplier(delegate, version);
    }
}
```

这个配置类故意不加 `@Configuration`。Spring Cloud LoadBalancer 会把 `@LoadBalancerClient` 指向的类放进一个子容器，加了 `@Configuration` 反而会被主容器扫描到，变成全局生效。

### 跑起来验证

```bash
# 两个提供者实例，版本不同
java -jar order-service-1.0.0.jar --server.port=8081 --spring.cloud.consul.discovery.metadata.version=v1
java -jar order-service-1.0.0.jar --server.port=8083 --spring.cloud.consul.discovery.metadata.version=v2

# 调用方
java -jar bff-1.0.0.jar --gray.version=v1
```

```bash
# 看注册进去没有
consul catalog services
# 看 passing 的实例和它们的元数据
curl -s "http://127.0.0.1:8500/v1/health/service/order-service?passing" | python3 -m json.tool
# 单独验证健康组
curl -s http://127.0.0.1:8081/actuator/health/consul
# 走调用方，多刷几次，servedBy 应该一直是 8081
curl -s http://127.0.0.1:8082/proxy/orders/1
```

把 `--gray.version=v2` 重启调用方，`servedBy` 会变成 8083。灰度逻辑跑通，再往下看故障排查。

## 四、四个真实会遇到的坑

### 坑一：数据库抖一下，实例全体被摘

**现象**：某个依赖短暂不可用，注册中心里该服务的实例全变 CRITICAL，网关 503，依赖恢复后服务还要几分钟才回来。

**怎么查**：`curl -s http://127.0.0.1:8500/v1/agent/checks` 看检查输出，里面会带具体 URL 和状态码。再 `curl` 一下那个 URL，如果返回的 JSON 里 `components.db.status` 是 DOWN，就实锤了。

**根因**：Consul 探的是聚合健康端点，依赖的故障被当成了实例的故障。

**怎么修**：按前面说的开独立健康组，只含 `ping`，检查路径指到 `/actuator/health/consul`。依赖故障走业务降级，不要让它影响服务发现。

### 坑二：实例一直 CRITICAL，调用方 503 说没有可用实例

**现象**：应用启动日志正常，Consul 里也能看到服务，但状态一直是 critical，调用方报 `No instances available for order-service`。

**怎么查**：先访问 `http://实例IP:端口/actuator/health/consul`。404 说明端点没开或者路径写错；401 说明加了安全拦截；连接超时说明注册的 IP 调用方根本到不了。

**根因**：三种情况最常见——没引 actuator、`management.endpoints.web.exposure.include` 没放行 health、多网卡注册了 Docker 网桥地址。

**怎么修**：补依赖，放行端点，用 `preferred-networks` 或 `ip-address` 指定注册地址。改完在 Consul UI 的节点页看 Address 字段，确认不是 `172.17.x.x`。

### 坑三：滚动发布时稳定出现 502

**现象**：每次发版，监控上都有几秒到几十秒的 502，集中在被停掉的旧实例上。

**怎么查**：对比发布时间和 Consul 里实例状态变化的时间。如果实例从目录里消失的时间晚于进程停止接客的时间，顺序就反了。

**根因**：优雅停机只处理存量请求，新请求在实例变 critical 之前仍会被路由过来。

**怎么修**：下线顺序改成「先反注册，再停机」。Kubernetes 里在 preStop 执行 `consul services deregister -id=<instance-id>`，然后 `sleep 10`，最后才发 SIGTERM。虚拟机部署就在发布脚本里做同样的事。

### 坑四：同一台机器起多个实例，Consul 里只剩一个

**现象**：明明起了三个进程，`consul catalog services` 只有一个实例，流量全压在一个进程上。

**怎么查**：`curl -s "http://127.0.0.1:8500/v1/catalog/service/order-service"`，看返回的 `ServiceID` 是不是重复。

**根因**：`instance-id` 写死成了服务名，后注册的把先注册的覆盖了。Consul 用 ServiceID 做唯一键。

**怎么修**：instance-id 里带上 IP 和端口，或者用 `${random.uuid}`。带端口更利于排查，重启后 id 也稳定。

## 五、Consul、Nacos、Eureka、Zookeeper 怎么选

选型没有银弹，只有场景匹配。四个方案的真实差异：

| 维度 | Consul | Nacos | Eureka | Zookeeper |
| --- | --- | --- | --- | --- |
| 一致性 | Raft，CP | AP 为主，可切 CP | AP | ZAB，CP |
| 健康检查 | HTTP/TCP/TTL/脚本，服务端做 | 心跳加主动探测 | 客户端心跳 | 临时节点会话 |
| 配置中心 | 有 KV，偏基础 | 内置，功能完整 | 无 | 有，但难用 |
| 多语言与 DNS | HTTP API 加 DNS 接口，支持好 | 以 Java 生态为主 | 基本只服务 Java | 客户端重 |
| 控制台与治理 | UI 偏运维视角 | 中文控制台，灰度、权重齐全 | 简陋 | 无 |

国内 Java 团队的新项目，我推荐 Nacos。服务发现加配置中心一套搞定，控制台和 Spring Cloud Alibaba 的整合都顺手，社区中文资料多。Consul 的优势在多语言和多云：Go、Node、Python 的服务都能用同一套 HTTP API 或 DNS 接口接入，ACL 和 intentions 做得比 Nacos 细，已经有 HashiCorp 技术栈的团队接进来成本最低。

Eureka 不要再用于新项目。1.x 长期只是维护状态，2.x 的开源分支早就停了，Spring Cloud 也把它从推荐列表里拿掉了。存量系统维持可以，扩容没意义。

Zookeeper 当注册中心是个历史包袱。它的会话机制和 watch 语义对服务发现来说过重，网络抖动时容易触发大量连接重建。老系统迁移的稳妥路径是双注册：应用同时注册到 ZK 和 Nacos，调用方逐步切读 Nacos，观察一段时间再摘 ZK。别一次性切，ZK 上的临时节点清理和客户端缓存都有坑。

规模上给个粗线：十几个服务、单机房，Nacos 单机加 MySQL 足够；上百服务、多机房，再考虑 Nacos 集群或者 Consul 多数据中心。别在服务还没上十个的时候纠结这套东西的高可用，先把健康检查配对。

## 六、总结

Consul 掉实例这件事，拆开只有三层：注册时身份对不对，检查时探的东西对不对，下线时顺序对不对。

身份这块盯住 instance-id 和注册 IP；检查这块别把依赖健康和实例健康混成一个端点；下线这块永远先摘流量再停进程。三件事做到，剩下的大部分是网络和配置的边角问题。

最后提醒一句：健康检查的间隔和超时不是越小越好。探得越勤，故障判定越快，误判也越多。生产上 5 到 10 秒的间隔、3 秒超时，再给 critical 状态留 90 秒清理窗口，是我用过比较稳的一组值。

文 / 会编程的吕洞宾

## 参考资料

- [Spring Cloud Consul Reference](https://docs.spring.io/spring-cloud-consul/reference/)
- [Consul Health Checks](https://developer.hashicorp.com/consul/docs/services/usage/checks)
- [Spring Cloud LoadBalancer](https://docs.spring.io/spring-cloud-commons/reference/spring-cloud-commons/loadbalancer.html)
- [Spring Boot: Graceful Shutdown](https://docs.spring.io/spring-boot/how-to/webserver.html)
