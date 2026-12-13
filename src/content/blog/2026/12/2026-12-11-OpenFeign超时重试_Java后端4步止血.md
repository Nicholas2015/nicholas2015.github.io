---
title: OpenFeign超时重试_Java后端4步止血
date: 2026-12-11 15:41:44
tags: ["Java", "Spring Cloud", "OpenFeign"]
categories: java
---

# OpenFeign超时重试_Java后端4步止血

> 上周有读者发来一段日志：订单服务调用户服务，用户服务那边一条 3 秒的慢请求，访问日志里却出现了 4 次；更糟的是积分接口被调了两遍，用户白拿了 20 分。他坚称自己配了 2 秒读超时，"不应该重试"。OpenFeign 最容易骗人的地方就在这：超时有四层，重试有三个来源，你配的那个数很可能不是最后生效的那个。这篇用一个能直接跑起来的两服务工程，把配置、代码和排查顺序一次讲清。

## 一、这个问题到底是什么

**Feign 调用的真实耗时，等于链路上所有超时点取最小值，再乘上实际尝试次数。** 你只改 read-timeout，等于只动了其中一个变量。

先看三个几乎每周都会遇到的现象：

- 读超时配了 2 秒，接口却要 8 秒才返回。
- 客户端只发了一次请求，服务端日志里同一个业务做了 3 次。
- 打开熔断后，所有 1 秒以上的接口集体降级，日志里连一个 SocketTimeoutException 都找不到。

这三个现象对应三个不同的层，混在一起看就会得出"配置没生效"的错误结论。

一次 Feign 调用要经过四个能决定"超时"的位置：

| 层 | 配置项 | 管的是什么 | 超时后的异常 |
| --- | --- | --- | --- |
| 建连 | spring.cloud.openfeign.client.config.default.connect-timeout | TCP 三次握手，单位毫秒 | ConnectTimeoutException |
| 读取 | spring.cloud.openfeign.client.config.default.read-timeout | 连接建立后等响应数据，单位毫秒 | SocketTimeoutException |
| 熔断限时 | TimeLimiter 的 timeoutDuration | 整个方法调用，包含内部重试 | TimeoutException |
| 上游调用方 | 自己的 RestTemplate / Feign / 网关 | 它愿意等多久 | 各自不同 |

只要有一层比你想的短，最终行为就以最短的那层为准。

重试也不是一个开关，而是三个独立来源：

| 来源 | 默认行为 | 什么情况会触发 | 在哪配 |
| --- | --- | --- | --- |
| Feign Retryer | 不重试 | IO 异常、连接超时、读超时被包装成 RetryableException | 自定义 Retryer Bean |
| LoadBalancer 换实例重试 | 需要额外依赖，默认不参与 | 连接失败后换一个实例，通常只对幂等方法 | LoadBalancer 配置 |
| 底层 HTTP 客户端 | 自带连接级重试 | 连接复用失败、连接被重置 | 客户端参数 |

三层叠起来，一次用户点击可以变成 3 次、6 次甚至 9 次下游调用。这就是"配了超时反而更慢"的真相。

还有个隐性成本：每次重试都要占一个连接。重试一多，连接池先满，报错从"超时"变成"等不到连接"，排查方向直接跑偏。

## 二、底层原理到底怎么回事

**Feign 的本质是一个 JDK 动态代理：接口方法被翻译成 HTTP 请求模板，再交给底层客户端发出去。** 超时和重试都发生在翻译之后、响应回来之前这段路上。

### 2.1 从接口方法到一次网络请求

你在接口上写 `@GetMapping("/{id}")`，启动时 Feign 会为这个接口生成一个代理对象。调用 `getUser(1L)` 时，代理做四件事：

1. 读方法上的注解，把 `/{id}` 替换成 `/users/1`。
2. 把参数编码成查询串或请求体。
3. 交给 `SynchronousMethodHandler`，由它调用 `Retryer` 开启重试循环。
4. 循环里调用 `Client`，Spring Cloud 注入的实现是负载均衡客户端，先选一个实例，再发请求。

关键在第 3 步和第 4 步：重试循环包在客户端外面，所以一次"业务调用"可能对应多次真实网络请求。

### 2.2 四种超时分别在哪爆

建连超时发生在 TCP 握手阶段。目标机器宕机、防火墙丢包、端口没开，都会卡在这里。DNS 解析不归它管，DNS 慢的时候 connect-timeout 已经开始了，但真正耗时在解析上，这类问题只能从日志时间戳看出来。

读超时发生在连接建立之后。请求已经发出去，服务端在慢查询里打转，客户端等到 read-timeout 就抛 SocketTimeoutException。注意它管的是"两次收到数据之间的间隔"，不是总时长；服务端一点点往外吐数据，可以拖很久都不触发。

熔断限时是另一套机制。打开 `spring.cloud.openfeign.circuitbreaker.enabled` 后，每次调用会被包进熔断器，TimeLimiter 把调用丢到另一个线程执行，到点直接返回 TimeoutException。Resilience4j 的 TimeLimiter 默认值是 1 秒，这个默认值不看你配的 read-timeout，短就直接砍。

上游超时最容易被忽略。网关等 3 秒，你的服务内部配 5 秒重试两次，网关早在第 3 秒就断开了，后面的重试全是无用功，还白白占着线程。

### 2.3 重试是怎么转起来的

Feign 的 `Retryer` 只有一个方法：`continueOrPropagate(RetryableException e)`。返回就继续下一次尝试，抛出就结束。

默认实现是 `Retryer.NEVER_RETRY`，也就是不重试。很多人以为"Feign 默认重试 5 次"，那是 Feign 自带 `Retryer.Default` 的构造默认值，不是你项目里的行为。

重试只对 `RetryableException` 生效。连接超时、读超时、连接被重置都会被包成它。HTTP 500 不会——服务端返回了响应，Feign 抛的是 `FeignException`，Retryer 不接。想重试 5xx，得自己写 `ErrorDecoder` 把特定状态码转成 RetryableException，这一步要非常小心，因为 500 往往代表服务端已经处理了一半。

一旦你注册了 `Retryer.Default(200, 1000, 3)`，语义是"最多 3 次尝试"，包含第一次。间隔按 200ms、400ms 递增，封顶 1 秒。

### 2.4 熔断器为什么让超时更短

熔断器本身不负责超时，它负责"失败够多就先别调了"。真正砍时间的是同一个包裹里的 TimeLimiter。

TimeLimiter 的执行模型是"另起一个线程跑，到点就放弃等待"。放弃等待不等于取消执行：被砍掉的那次请求还在服务端跑，可能已经把数据写进库了。这就是幽灵写入的来源——客户端认为失败并降级，服务端认为成功。

所以熔断场景下必须回答一个问题：这次调用失败了，服务端到底做没做？回答不了，就只能靠幂等键兜底。

### 2.5 幂等是重试的前提

重试解决的是"网络可能丢了响应"，代价是"服务端可能收到多次"。这两件事天生矛盾，唯一的解法是让重复请求无害。

做法不复杂：客户端为一次业务操作生成一个唯一键，放在请求头里；服务端用唯一索引或 Redis 的 `SETNX` 挡住第二次。键的粒度是"一次业务意图"，不是"一次 HTTP 请求"——同一次下单的重试必须共用同一个键，用户点两次下单则应该是两个键。

想清楚这一点，后面所有配置才有意义。

## 三、实战：手把手写代码

**这一节给你两个能独立启动的 Spring Boot 工程：user-service 跑在 8081，order-service 跑在 8080。** 不装注册中心，用 Spring Cloud 自带的 SimpleDiscoveryClient 把实例地址写死在配置里，启动就能跑通完整调用链。

工程结构：

```text
feign-timeout-demo
├── user-service
│   ├── pom.xml
│   └── src/main
│       ├── java/com/example/user
│       │   ├── UserServiceApplication.java
│       │   ├── dto/User.java
│       │   ├── dto/PointsResult.java
│       │   └── web/UserController.java
│       └── resources/application.yml
└── order-service
    ├── pom.xml
    └── src/main
        ├── java/com/example/order
        │   ├── OrderServiceApplication.java
        │   ├── client/UserClient.java
        │   ├── client/UserClientConfig.java
        │   ├── client/UserClientFallback.java
        │   ├── config/ResilienceConfig.java
        │   ├── controller/OrderController.java
        │   ├── dto/User.java
        │   └── dto/PointsResult.java
        └── resources/application.yml
```

### 3.1 服务端的 pom.xml

只有 Web 依赖，不需要 Spring Cloud。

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
    <artifactId>user-service</artifactId>
    <version>1.0.0</version>
    <name>user-service</name>

    <properties>
        <java.version>21</java.version>
    </properties>

    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-web</artifactId>
            <version>4.2.0</version>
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

### 3.2 服务端代码

启动类：

```java
package com.example.user;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class UserServiceApplication {

    public static void main(String[] args) {
        SpringApplication.run(UserServiceApplication.class, args);
    }
}
```

两个返回对象。用 record 少写一堆 getter，Jackson 能直接序列化：

```java
package com.example.user.dto;

public record User(Long id, String name, int points) {
}
```

```java
package com.example.user.dto;

public record PointsResult(Long userId, int points, boolean duplicated) {
}
```

控制器里有一个慢接口和一个带幂等的加积分接口。积分和已处理的键都放在内存里，只为演示；生产环境换成数据库唯一索引加 Redis。

```java
package com.example.user.web;

import com.example.user.dto.PointsResult;
import com.example.user.dto.User;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/users")
public class UserController {

    private static final Logger log = LoggerFactory.getLogger(UserController.class);

    private final Map<Long, AtomicInteger> points = new ConcurrentHashMap<>();
    private final Set<String> processedKeys = ConcurrentHashMap.newKeySet();

    @GetMapping("/{id}")
    public User getUser(@PathVariable("id") Long id) {
        log.info("查询用户 id={}", id);
        return new User(id, "用户" + id, points.computeIfAbsent(id, k -> new AtomicInteger(100)).get());
    }

    @GetMapping("/slow/{id}")
    public User getSlowUser(@PathVariable("id") Long id,
                            @RequestParam("delay") long delay) throws InterruptedException {
        log.info("慢查询开始 id={}, delay={}ms", id, delay);
        Thread.sleep(delay);
        log.info("慢查询结束 id={}", id);
        return new User(id, "用户" + id, points.computeIfAbsent(id, k -> new AtomicInteger(100)).get());
    }

    @PostMapping("/{id}/points")
    public PointsResult addPoints(@PathVariable("id") Long id,
                                  @RequestParam("amount") int amount,
                                  @RequestHeader("Idempotency-Key") String idempotencyKey) {
        boolean firstTime = processedKeys.add(idempotencyKey);
        AtomicInteger counter = points.computeIfAbsent(id, k -> new AtomicInteger(100));
        if (!firstTime) {
            log.info("重复请求被拦截 id={}, key={}", id, idempotencyKey);
            return new PointsResult(id, counter.get(), true);
        }
        int current = counter.addAndGet(amount);
        log.info("加积分 id={}, amount={}, 当前={}", id, amount, current);
        return new PointsResult(id, current, false);
    }
}
```

配置文件：

```yaml
server:
  port: 8081

spring:
  application:
    name: user-service

logging:
  level:
    com.example.user: INFO
```

### 3.3 客户端的 pom.xml

关键是 `spring-cloud-dependencies` 的版本要和 Spring Boot 对齐。Spring Cloud 2026.0.0 这条线对应 Spring Boot 4.2.x，混搭别的版本启动就会报兼容性错误。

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
    <artifactId>order-service</artifactId>
    <version>1.0.0</version>
    <name>order-service</name>

    <properties>
        <java.version>21</java.version>
        <spring-cloud.version>2026.0.0</spring-cloud.version>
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
            <version>4.2.0</version>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-actuator</artifactId>
            <version>4.2.0</version>
        </dependency>
        <dependency>
            <groupId>org.springframework.cloud</groupId>
            <artifactId>spring-cloud-starter-openfeign</artifactId>
            <version>5.1.0</version>
        </dependency>
        <dependency>
            <groupId>org.springframework.cloud</groupId>
            <artifactId>spring-cloud-starter-circuitbreaker-resilience4j</artifactId>
            <version>5.1.0</version>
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

启动类打开 Feign 扫描：

```java
package com.example.order;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.cloud.openfeign.EnableFeignClients;

@SpringBootApplication
@EnableFeignClients(basePackages = "com.example.order.client")
public class OrderServiceApplication {

    public static void main(String[] args) {
        SpringApplication.run(OrderServiceApplication.class, args);
    }
}
```

客户端 DTO 和服务端字段一一对应：

```java
package com.example.order.dto;

public record User(Long id, String name, int points) {
}
```

```java
package com.example.order.dto;

public record PointsResult(Long userId, int points, boolean duplicated) {
}
```

Feign 接口。`configuration` 指定这个客户端专用的配置类，`fallback` 指定降级实现：

```java
package com.example.order.client;

import com.example.order.dto.PointsResult;
import com.example.order.dto.User;
import org.springframework.cloud.openfeign.FeignClient;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestParam;

@FeignClient(
        name = "user-service",
        path = "/users",
        configuration = UserClientConfig.class,
        fallback = UserClientFallback.class
)
public interface UserClient {

    @GetMapping("/{id}")
    User getUser(@PathVariable("id") Long id);

    @GetMapping("/slow/{id}")
    User getSlowUser(@PathVariable("id") Long id, @RequestParam("delay") long delay);

    @PostMapping("/{id}/points")
    PointsResult addPoints(@PathVariable("id") Long id,
                           @RequestParam("amount") int amount,
                           @RequestHeader("Idempotency-Key") String idempotencyKey);
}
```

重试配置类。注意它没有 `@Configuration` 注解，只挂在单个客户端上；一旦加上 `@Configuration` 又被组件扫描到，这个 Retryer 会变成全局配置，所有 Feign 客户端一起重试。

```java
package com.example.order.client;

import feign.Retryer;
import org.springframework.context.annotation.Bean;

public class UserClientConfig {

    @Bean
    public Retryer userClientRetryer() {
        return new Retryer.Default(200, 1000, 3);
    }
}
```

降级实现必须实现同一个接口，并且是一个 Bean。里面只做静态兜底，绝不再发远程调用：

```java
package com.example.order.client;

import com.example.order.dto.PointsResult;
import com.example.order.dto.User;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;

@Component
public class UserClientFallback implements UserClient {

    private static final Logger log = LoggerFactory.getLogger(UserClientFallback.class);

    @Override
    public User getUser(Long id) {
        log.warn("查询用户触发降级, id={}", id);
        return new User(id, "未知用户", 0);
    }

    @Override
    public User getSlowUser(Long id, long delay) {
        log.warn("慢查询触发降级, id={}, delay={}", id, delay);
        return new User(id, "未知用户", 0);
    }

    @Override
    public PointsResult addPoints(Long id, int amount, String idempotencyKey) {
        log.warn("加积分触发降级, id={}, key={}", id, idempotencyKey);
        return new PointsResult(id, -1, false);
    }
}
```

熔断器配置。这里显式把 TimeLimiter 调到 6 秒，就是为了不让 1 秒的默认值抢在 read-timeout 前面：

```java
package com.example.order.config;

import io.github.resilience4j.circuitbreaker.CircuitBreakerConfig;
import io.github.resilience4j.timelimiter.TimeLimiterConfig;
import java.time.Duration;
import org.springframework.cloud.circuitbreaker.resilience4j.Resilience4JCircuitBreakerFactory;
import org.springframework.cloud.circuitbreaker.resilience4j.Resilience4JConfigBuilder;
import org.springframework.cloud.client.circuitbreaker.Customizer;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration
public class ResilienceConfig {

    @Bean
    public Customizer<Resilience4JCircuitBreakerFactory> defaultCircuitBreakerCustomizer() {
        return factory -> factory.configureDefault(id -> new Resilience4JConfigBuilder(id)
                .timeLimiterConfig(TimeLimiterConfig.custom()
                        .timeoutDuration(Duration.ofSeconds(6))
                        .build())
                .circuitBreakerConfig(CircuitBreakerConfig.custom()
                        .slidingWindowSize(10)
                        .minimumNumberOfCalls(5)
                        .failureRateThreshold(50.0f)
                        .waitDurationInOpenState(Duration.ofSeconds(10))
                        .permittedNumberOfCallsInHalfOpenState(2)
                        .build())
                .build());
    }
}
```

对外接口。积分接口的幂等键用订单号拼出来，同一个订单重复请求只会加一次分：

```java
package com.example.order.controller;

import com.example.order.client.UserClient;
import com.example.order.dto.PointsResult;
import com.example.order.dto.User;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/orders")
public class OrderController {

    private final UserClient userClient;

    public OrderController(UserClient userClient) {
        this.userClient = userClient;
    }

    @GetMapping("/{orderId}")
    public User orderOwner(@PathVariable("orderId") Long orderId) {
        return userClient.getUser(orderId);
    }

    @GetMapping("/slow/{orderId}")
    public User slow(@PathVariable("orderId") Long orderId,
                     @RequestParam(value = "delay", defaultValue = "3000") long delay) {
        return userClient.getSlowUser(orderId, delay);
    }

    @PostMapping("/{orderId}/reward")
    public PointsResult reward(@PathVariable("orderId") Long orderId,
                               @RequestParam(value = "amount", defaultValue = "10") int amount) {
        return userClient.addPoints(orderId, amount, "order-reward-" + orderId);
    }
}
```

配置文件。超时、日志、简单服务发现、熔断开关都在这里：

```yaml
server:
  port: 8080

spring:
  application:
    name: order-service
  cloud:
    discovery:
      client:
        simple:
          instances:
            user-service:
              - uri: http://127.0.0.1:8081
    openfeign:
      circuitbreaker:
        enabled: true
      micrometer:
        enabled: true
      client:
        config:
          default:
            connect-timeout: 500
            read-timeout: 1500
            logger-level: full

logging:
  level:
    com.example.order.client.UserClient: DEBUG

management:
  endpoints:
    web:
      exposure:
        include: health,metrics
```

### 3.4 跑起来看现象

先启动 user-service，再启动 order-service，然后敲：

```bash
curl "http://127.0.0.1:8080/orders/slow/1?delay=3000"
```

你会看到三样东西：

- 客户端约 5 秒后返回降级数据，不是 3 秒，也不是 1.5 秒。
- 服务端日志里"慢查询开始"出现 3 次，"慢查询结束"一次都没有——每次都在 sleep 结束前被客户端断开。
- 客户端日志里 3 条读取超时，间隔大约 200ms、400ms。

算一下账：3 次尝试，每次卡满 1.5 秒，加两次退避 0.2 秒和 0.4 秒，合计约 5.1 秒。TimeLimiter 给的 6 秒刚好够用，所以最终由 Retryer 收尾，而不是熔断器。

把 `timeout-duration` 改回 1 秒再跑一次，结果完全不同：1 秒就降级，服务端只收到 1 次请求，而且那次请求还在后台跑完。同一个接口，两种超时，服务端承受的写入次数差 3 倍。

再验证幂等：

```bash
curl -X POST "http://127.0.0.1:8080/orders/1/reward?amount=10"
curl -X POST "http://127.0.0.1:8080/orders/1/reward?amount=10"
```

第一次返回 `duplicated=false`，第二次返回 `duplicated=true`，积分只加了一次。第一次调用即使内部超时重试了 3 次，服务端也只记一次账。

### 3.5 四步止血

**第一步，给整条链路算时间预算。** 从最外层往里推：网关 3 秒，那订单服务最多 2.5 秒；订单服务调用户服务，read-timeout 乘尝试次数加退避必须小于 2.5 秒。算不过来就减重试次数，别指望调大上游超时。

**第二步，只留一层重试，只给幂等操作开。** 有了 Retryer 就别再开 LoadBalancer 重试，有了幂等键才允许重试 POST。查询接口重试相对安全，写接口没有幂等键就别重试。

**第三步，熔断的限时显式配置。** 默认 1 秒对内部 RPC 太短，按 P99 加一点余量设，并且让它比 read-timeout 乘次数略大，否则熔断器永远抢在重试前面。

**第四步，日志带上尝试序号和耗时。** 在 Retryer 外层加一个 RequestInterceptor 不够，最省事的做法是看服务端访问日志的请求次数，和客户端一条业务日志对账。次数不一致，就说明有重试。

## 四、踩坑经验和最佳实践

**坑一：开了熔断，接口全在 1 秒降级。** 现象是日志里只有 `TimeoutException`，没有 `SocketTimeoutException`，服务端还在慢慢跑。根因是 Resilience4j 的 TimeLimiter 默认 1 秒，和 read-timeout 无关。改法就是上面那个 `Customizer`，显式设 `timeoutDuration`。

**坑二：read-timeout 配了不生效。** 常见原因是项目里有人定义了一个 `Request.Options` Bean，或者在自己的 `@FeignClient(configuration = ...)` 里 `new Request.Options(...)`，直接把配置项覆盖了。排查时全局搜 `Request.Options`，再看这个配置类是不是被 `@Configuration` 加组件扫描变成了全局配置。

**坑三：降级方法里又调远程。** 用户服务挂了，降级方法去调另一个服务拿默认值，另一个服务也跟着挂，一条链路变成一片。降级只能返回常量、本地缓存或者空对象，并且要能接受"这个值是假的"。

**坑四：重试把连接池打满。** 现象是 `Timeout waiting for connection from pool`，或者大量请求卡在获取连接。重试期间连接不会立刻释放，3 次重试意味着 3 倍连接占用。要么调小重试次数，要么把连接池和超时一起算。

**坑五：以为 500 会重试。** 服务端抛异常返回 500，Feign 抛 `FeignException`，Retryer 不接，所以只调了一次。这个行为其实是对的，别为了"看起来更健壮"去自定义 ErrorDecoder 重试所有 5xx，那是在放大故障。

最佳实践就三条：超时按链路预算设，重试按幂等能力开，降级按"能返回假数据"写。

## 五、性能对比和技术选型

**同步调用优先 OpenFeign，但要接受它多一层代理和重试循环的开销。** 单次调用多几毫秒，换来声明式接口和统一的编解码、日志、熔断集成，内部服务之间这笔账划算。

| 方案 | 编程模型 | 适合场景 | 注意点 |
| --- | --- | --- | --- |
| OpenFeign | 声明式、同步阻塞 | 内部服务互调，接口稳定 | 重试和超时要显式配，别叠三层 |
| RestClient | 编程式、同步阻塞 | 调用少量外部接口 | 没有代理开销，重试要自己包 |
| WebClient | 响应式、非阻塞 | 高并发聚合、BFF | 阻塞代码混进去会毁掉整个事件循环 |

重试方案的选择更简单：

- Feign 自带 Retryer：只认 IO 异常，配置最少，适合"网络抖一下再试一次"。
- Spring Retry：注解式，能和 LoadBalancer 的重试合在一起，适合需要按异常类型细分的场景。
- Resilience4j Retry：和熔断共用一套配置，能按异常和状态码过滤，适合已经把熔断接进来的项目。

我的建议是：一个客户端只留一种重试。混着用的时候，你以为的 2 次会变成 6 次，而且没人能从配置里一眼看出来。

## 六、总结

OpenFeign 的超时从来不是一个数字，而是一份链路预算。

- 四层超时取最小值：建连、读取、熔断限时、上游等待。
- 三个重试来源只留一个，且只给幂等操作开。
- 熔断的 TimeLimiter 默认 1 秒，必须显式改，否则它总是最先动手。
- 重试的前提是幂等键，键的粒度是一次业务意图。
- 排查顺序：先看异常类型，再数服务端请求次数，最后对时间戳。

那位读者最后改了两处：把 TimeLimiter 调到 8 秒，把积分接口加上订单号幂等键。慢接口还是慢，但不再重复加分，也不会 1 秒就假成功。

超时配错不会让系统立刻崩，它只会让系统在压力下做出你没预料的事。这比崩了更难查。

## 参考资料

- [Spring Cloud OpenFeign Reference](https://docs.spring.io/spring-cloud-openfeign/reference/)
- [Spring Cloud CircuitBreaker Reference](https://docs.spring.io/spring-cloud-circuitbreaker/reference/)
- [OpenFeign 源码仓库（Retryer 与 Client 实现）](https://github.com/OpenFeign/feign)
