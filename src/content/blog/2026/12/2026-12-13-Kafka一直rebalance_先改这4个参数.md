---
title: Kafka一直rebalance_先改这4个参数
date: 2026-12-13 16:35:20
tags: ["Java", "Kafka", "Spring Boot"]
categories: java
---

# Kafka一直rebalance_先改这4个参数

> 凌晨一点，订单服务的消费 lag 从两万跳到八十万，监控在响。日志里每半分钟刷一次 Revoke previously assigned partitions，紧接着又是 (Re-)joining group。运维加了两台机器，lag 反而更高。重启，二十分钟后同样的日志又来了。这不是"消费太慢"，是消费组在反复分家产——每个消费者还没干几分钟活，就被踢出组再拉回来。这篇把 rebalance 的触发条件、四个关键参数、以及怎么让它别再循环讲清楚。

## 一、rebalance 到底是什么，为什么它一循环就没人干活

**rebalance 是同一个消费组里所有消费者重新分配 partition 的过程，它本身不是故障，反复触发才是。**

换个说法。一个消费组就像一间会议室里的四个人，topic 的 12 个 partition 是桌上的 12 摞文件。谁负责哪几摞，得开会定。有人进门、有人出门、有人没按时举手报到，就得重新开会分文件。会没开完，谁都别想干活。

Kafka 的这次"开会"要占掉实打实的时间：所有消费者先停下、交出自己手上的 partition、等协调者重新算、再领新的一批。整个过程从几百毫秒到几十秒不等，取决于组里有多少人。

一个 rebalance 循环长这样：

1. 消费者 A 处理一批消息花了 6 分钟
2. 超过 max.poll.interval.ms（默认 5 分钟），协调者认定 A 已经死了
3. 触发 rebalance，A 手上 3 个 partition 交给 B、C
4. B、C 从上次提交的位点继续，重复消费一段，处理更慢
5. B 也超时，再 rebalance

lag 曲线会变成锯齿：涨上去，掉一点，再涨。加机器只会让每次 rebalance 更慢，因为参与"开会"的人更多了。

### 怎么确认你遇到的是这个问题

别猜，三条命令就够。

**看消费组成员有没有在换。** CONSUMER-ID 一栏如果每次执行都不一样，说明成员在不停进出：

```bash
kafka-consumer-groups.sh --bootstrap-server 127.0.0.1:9092 \
  --describe --group order-consumer-group
```

**搜日志里的关键词。** 一个健康的组，这几行一天出现不了几次；循环的组，几十秒一次：

```bash
grep -E "Revoke|Re-join|has left|Attempt to heartbeat" app.log | tail -50
```

**看异常里有没有 CommitFailedException。** 这个异常的意思不是"提交失败请重试"，而是"你已经不在这个组里了，你的位点我不收"。看到它基本可以定性。

## 二、两层心跳：多数循环死在第二层

**Kafka 用两个独立的机制判断消费者是否存活，一个走后台线程，一个靠业务代码主动回到 poll，撑不住的通常是后者。**

### 第一层：session.timeout.ms 与心跳线程

消费者启动后会拉起一个心跳线程，每隔 heartbeat.interval.ms 给 GroupCoordinator（某个 broker 上的组协调者）发一次 Heartbeat 请求，说"我还在"。

协调者连续 session.timeout.ms 没收到心跳，就把这个成员标记为死亡，触发 rebalance。

这一层和业务代码没关系，只要进程活着、网络通着、GC 没把整个 JVM 停住十几秒，心跳就能发出去。默认 session.timeout.ms 是 45 秒，heartbeat.interval.ms 是 3 秒——Kafka 要求心跳间隔低于会话超时的三分之一，这个比例不是随便定的，是留给网络抖动的余量。

### 第二层：max.poll.interval.ms 与 poll 循环

这一层才是关键。消费者调用一次 poll() 拿到一批消息，然后代码开始处理，处理完再调一次 poll()。两次 poll() 之间超过 max.poll.interval.ms（默认 300000 毫秒，也就是 5 分钟），消费者会**主动**发 LeaveGroup 退出，协调者立刻 rebalance。

注意区别：第一层是"我以为你死了"，第二层是"你自己说你要走"。第二层不需要进程崩溃、不需要网络问题，只要业务代码慢一点就会触发。

算一笔账，这就是最常见的死法：

- max.poll.records = 500（默认值）
- 一条消息平均处理 800 毫秒（查库 + 调下游 + 写日志）
- 一批 = 500 × 0.8 = 400 秒
- 400 秒 > 300 秒

每一批都超时，每一次超时都被踢，踢完重投，重投的消息里还有一半是刚处理过的。循环成立。

| 参数 | 管什么 | 默认值 | 谁触发 |
| --- | --- | --- | --- |
| session.timeout.ms | 心跳断了多久算死 | 45000 | 协调者判定 |
| heartbeat.interval.ms | 心跳多久发一次 | 3000 | 消费者主动发 |
| max.poll.interval.ms | 两次 poll 最长间隔 | 300000 | 消费者主动退组 |
| max.poll.records | 一次 poll 拉多少条 | 500 | 决定上面那笔账 |

### 第三层认知：rebalance 有两种，代价差一个数量级

老协议（Eager，比如 RangeAssignor）的做法是"全部收回再重新分"。12 个 partition 里只动了 1 个，另外 11 个也得停手。

增量协作式（CooperativeStickyAssignor，KIP-429）只迁移真正需要动的 partition，剩下的继续消费，不中断。代价是需要组内所有消费者都支持，滚动升级期间会有一次过渡。

有个容易被忽略的细节：kafka-clients 默认把 RangeAssignor 和 CooperativeStickyAssignor 都列在候选里，协商时取"所有成员都支持的第一个"，而 Range 排在前面。所以**不显式指定，跑的还是 Eager**。

再补一个：静态成员（group.instance.id，KIP-345）。给每个实例一个固定 ID 后，实例重启在 session.timeout.ms 内回来，协调者认为还是原来那个人，不触发 rebalance。滚动发布时这一条能省掉大量抖动。

## 三、实战：一个能跑起来、也能复现问题的消费端

**这套代码的目标不是"能收消息"，而是把 rebalance 的诱因摆在明面上：处理耗时被记录、位点手动提交、重复消息被唯一键挡住。**

### 3.1 依赖与工程骨架

spring-kafka 是 Spring 对 Kafka 官方客户端的封装，@KafkaListener 这些注解都来自它。H2 只是给幂等表一个不用装数据库的落脚点，生产里换成 MySQL 就行，代码一行不用改。

```xml
<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 https://maven.apache.org/xsd/maven-4.0.0.xsd">
    <modelVersion>4.0.0</modelVersion>

    <parent>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-starter-parent</artifactId>
        <version>4.1.0</version>
        <relativePath/>
    </parent>

    <groupId>com.example</groupId>
    <artifactId>kafka-rebalance-demo</artifactId>
    <version>1.0.0</version>
    <name>kafka-rebalance-demo</name>
    <description>Kafka 消费组 rebalance 排查与幂等消费示例</description>

    <properties>
        <java.version>21</java.version>
    </properties>

    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-web</artifactId>
            <version>4.1.0</version>
        </dependency>
        <dependency>
            <groupId>org.springframework.kafka</groupId>
            <artifactId>spring-kafka</artifactId>
            <version>4.1.3</version>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-jdbc</artifactId>
            <version>4.1.0</version>
        </dependency>
        <dependency>
            <groupId>com.h2database</groupId>
            <artifactId>h2</artifactId>
            <version>2.4.240</version>
            <scope>runtime</scope>
        </dependency>
    </dependencies>

    <build>
        <plugins>
            <plugin>
                <groupId>org.springframework.boot</groupId>
                <artifactId>spring-boot-maven-plugin</artifactId>
                <version>4.1.0</version>
            </plugin>
        </plugins>
    </build>
</project>
```

topic 自己先建好，12 个分区就是 12 摞文件，消费并行度上限由它决定：

```bash
kafka-topics.sh --bootstrap-server 127.0.0.1:9092 \
  --create --topic order-events --partitions 12 --replication-factor 1
```

### 3.2 消息体与幂等表

OrderEvent 用 record 就够了，Kafka 的 JSON 反序列化不要求无参构造。字段里故意不放 LocalDateTime，免得读者还要多配一个 JavaTimeModule。

```java
package com.example.kafkademo.model;

/**
 * 订单创建事件。eventId 就是订单号，用它做幂等键。
 */
public record OrderEvent(String eventId,
                         String userId,
                         long amount,
                         long createdAt) {
}
```

幂等表的主键是 event_id。插入冲突就说明是重复消息，直接放过，不要再写一次。

```sql
CREATE TABLE IF NOT EXISTS order_event (
    event_id    VARCHAR(64) PRIMARY KEY,
    user_id     VARCHAR(64) NOT NULL,
    amount      BIGINT      NOT NULL,
    consumed_at TIMESTAMP   NOT NULL
);
```

```java
package com.example.kafkademo;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class KafkaRebalanceDemoApplication {

    public static void main(String[] args) {
        SpringApplication.run(KafkaRebalanceDemoApplication.class, args);
    }
}
```

### 3.3 配置：每个参数为什么是这个值

这段 yml 里没有一处是随手抄的默认值，每一行都在解决第二节里的某个问题。

```yaml
server:
  port: 8080

spring:
  application:
    name: kafka-rebalance-demo

  # 只为演示幂等表，生产换成 MySQL 连接串
  datasource:
    url: jdbc:h2:mem:kafka_demo;DB_CLOSE_DELAY=-1
    driver-class-name: org.h2.Driver
    username: sa
    password: ""
  sql:
    init:
      mode: always

  kafka:
    bootstrap-servers: 127.0.0.1:9092

    producer:
      key-serializer: org.apache.kafka.common.serialization.StringSerializer
      value-serializer: org.springframework.kafka.support.serializer.JsonSerializer
      # 等所有副本确认，配合下面幂等生产者，重试也不会写出重复消息
      acks: all
      properties:
        enable.idempotence: true

    consumer:
      group-id: order-consumer-group
      key-deserializer: org.apache.kafka.common.serialization.StringDeserializer
      value-deserializer: org.springframework.kafka.support.serializer.JsonDeserializer
      auto-offset-reset: earliest
      # 原来 500，一批 400 秒必然超时；压到 200，单批控制在 160 秒左右
      max-poll-records: 200
      properties:
        # 反序列化白名单，不配直接抛异常
        spring.json.trusted.packages: com.example.kafkademo.model
        # 消息头不带类型信息时，按这个类型反序列化
        spring.json.value.default.type: com.example.kafkademo.model.OrderEvent
        spring.json.use.type.headers: false
        # 比最坏的单批耗时留足余量，也不调到 10 分钟假装没事
        max.poll.interval.ms: 180000
        # 会话超时 45 秒，心跳必须低于它的三分之一，否则容易被误判
        session.timeout.ms: 45000
        heartbeat.interval.ms: 3000
        # 默认协商结果是 Range（全停），显式换成增量式，只迁移要动的分区
        partition.assignment.strategy: org.apache.kafka.clients.consumer.CooperativeStickyAssignor
        # 静态成员：滚动发布时同一实例回来不算新成员，不触发 rebalance
        group.instance.id: ${HOSTNAME:consumer-local-1}

    listener:
      # 处理成功才提交位点，失败的位置不前进，代价是可能重复消费
      ack-mode: manual
      # 每个实例 4 个消费线程，12 分区 ÷ 3 实例 × 4 线程正好铺满
      concurrency: 4
```

max.poll.interval.ms 这里填 180 秒，比默认的 300 秒还小，很多人觉得反了。逻辑是这样：该做的是把单批耗时压到远低于阈值，然后让超时早点暴露问题，而不是把阈值调到 10 分钟掩盖症状。5 分钟改 10 分钟，只是把"每批都超时"变成"每两批超时一次"。

### 3.4 生产者：用业务键决定分区

同一个用户的订单必须落在同一个 partition，否则下游按用户维度处理就全乱了。所以 send 的第二个参数传 userId 当 key，Kafka 对 key 做哈希定分区。

```java
package com.example.kafkademo.producer;

import com.example.kafkademo.model.OrderEvent;
import org.apache.kafka.clients.producer.RecordMetadata;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.kafka.core.KafkaTemplate;
import org.springframework.kafka.support.SendResult;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.TimeUnit;

@RestController
@RequestMapping("/orders")
public class OrderProducerController {

    private static final Logger log = LoggerFactory.getLogger(OrderProducerController.class);
    private static final String TOPIC = "order-events";

    private final KafkaTemplate<String, OrderEvent> kafkaTemplate;

    public OrderProducerController(KafkaTemplate<String, OrderEvent> kafkaTemplate) {
        this.kafkaTemplate = kafkaTemplate;
    }

    @PostMapping("/{orderId}")
    public Map<String, Object> send(@PathVariable String orderId,
                                    @RequestParam String userId,
                                    @RequestParam long amount) {
        OrderEvent event = new OrderEvent(orderId, userId, amount, System.currentTimeMillis());

        // key 用 userId：同一用户的消息永远进同一个 partition，天然有序
        SendResult<String, OrderEvent> result;
        try {
            result = kafkaTemplate.send(TOPIC, userId, event).get(3, TimeUnit.SECONDS);
        } catch (Exception e) {
            log.error("发送失败 orderId={}", orderId, e);
            throw new IllegalStateException("发送 Kafka 失败: " + orderId, e);
        }

        RecordMetadata metadata = result.getRecordMetadata();
        log.info("已发送 orderId={} partition={} offset={}",
                orderId, metadata.partition(), metadata.offset());

        Map<String, Object> body = new LinkedHashMap<>();
        body.put("orderId", orderId);
        body.put("partition", metadata.partition());
        body.put("offset", metadata.offset());
        return body;
    }
}
```

### 3.5 消费者：手动提交、按耗时告警、重复消息吞掉

三段逻辑，每段都有理由。

第一，**先处理再 ack**。ack-mode 为 manual 时不调 acknowledge() 位点就不前进，进程挂了消息会重投。这就是"至少一次"的来源，也是幂等必须存在的原因。

第二，**记录单条耗时，超过阈值打 WARN**。这一行日志是以后定位 rebalance 循环最直接的线索，比任何监控面板都快。

第三，**唯一键冲突不报错**。DuplicateKeyException 说明这条消息之前处理过了，属于 rebalance 后的正常重投，吞掉。

```java
package com.example.kafkademo.consumer;

import com.example.kafkademo.model.OrderEvent;
import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.kafka.annotation.KafkaListener;
import org.springframework.kafka.support.Acknowledgment;
import org.springframework.stereotype.Component;

@Component
public class OrderEventConsumer {

    private static final Logger log = LoggerFactory.getLogger(OrderEventConsumer.class);

    /** 单条处理超过这个耗时就要警觉，它决定 max.poll.interval.ms 会不会被打爆 */
    private static final long SLOW_THRESHOLD_MILLIS = 800L;

    private final JdbcTemplate jdbcTemplate;

    public OrderEventConsumer(JdbcTemplate jdbcTemplate) {
        this.jdbcTemplate = jdbcTemplate;
    }

    @KafkaListener(topics = "order-events", groupId = "order-consumer-group")
    public void onMessage(ConsumerRecord<String, OrderEvent> record, Acknowledgment ack) {
        OrderEvent event = record.value();
        long begin = System.currentTimeMillis();

        try {
            jdbcTemplate.update(
                    "insert into order_event(event_id, user_id, amount, consumed_at) values (?, ?, ?, ?)",
                    event.eventId(), event.userId(), event.amount(),
                    new java.sql.Timestamp(event.createdAt()));

            // 处理成功才提交位点
            ack.acknowledge();

            long cost = System.currentTimeMillis() - begin;
            if (cost > SLOW_THRESHOLD_MILLIS) {
                log.warn("单条处理偏慢 cost={}ms eventId={} partition={} offset={}",
                        cost, event.eventId(), record.partition(), record.offset());
            }
        } catch (DuplicateKeyException e) {
            // rebalance 之后的重投，之前已经处理过了，直接确认掉
            ack.acknowledge();
            log.info("重复消息已忽略 eventId={} partition={} offset={}",
                    event.eventId(), record.partition(), record.offset());
        } catch (Exception e) {
            // 不提交，抛出去让容器重试；重试耗尽后由错误处理器决定进死信还是丢弃
            log.error("处理失败 eventId={} partition={} offset={}",
                    event.eventId(), record.partition(), record.offset(), e);
            throw e;
        }
    }
}
```

### 3.6 压一把试试

```bash
# 同一个订单发两次，验证幂等；换不同 userId，验证分区
curl -X POST "http://127.0.0.1:8080/orders/A1001?userId=u-88&amount=9900"
curl -X POST "http://127.0.0.1:8080/orders/A1001?userId=u-88&amount=9900"
```

第一次日志是"已发送 partition=7 offset=0"，消费端插入成功；第二次 offset 变成 1，消费端打出"重复消息已忽略"。表里始终只有一行——这就是把 rebalance 的副作用挡在门外的样子。

## 四、踩坑经验：四个真实故障，按这个顺序查

**先看单条耗时，再看 max-poll-records，最后才动超时参数——大部分人反过来调，越调越乱。**

### 坑一：max.poll.records 默认 500，一批就是五分钟

现象：lag 锯齿状上涨，CONSUMER-ID 每几分钟换一次，重启只能好十分钟。

怎么发现：消费端日志里连续出现"处理偏慢"，拿耗时一算，500 条 × 均值 700ms 就超过 300 秒了。

根因：默认批次大小是按"单条处理毫秒级"假设的，你的业务每条都查库调接口，这个假设早就不成立。

修法：先把 max-poll-records 压到 100~200，单批耗时回到 100 秒以内；处理逻辑真正重的地方再拆异步。别一上来就把 max.poll.interval.ms 调成 10 分钟。

### 坑二：session.timeout.ms 调小，误踢反而更频繁

现象：进程活着、CPU 也不高，组里却时不时少一个人。

怎么发现：日志里 Attempt to heartbeat failed 的时间点和 Full GC 对得上。

根因：一次 8 秒的 Full GC 加上网络重传，心跳就可能超过会话超时。会话超时被当成"及时发现问题"的参数，越调越小，误判越多。

修法：session.timeout.ms 保持 45 秒，heartbeat.interval.ms 保持 3 秒，精力放在减少 GC 停顿上。默认值不是保守，是被生产环境教育过的。

### 坑三：消费线程里同步调下游，没设超时

现象：平时好好的，下游一抖动，整组开始 rebalance。

怎么发现："处理偏慢"的日志集中出现在某个下游接口的调用时间窗里。

根因：HTTP 客户端没设 connect/read timeout，下游卡 3 分钟，poll 就 3 分钟不回来，直接顶到 max.poll.interval.ms。

修法：所有外部调用显式设超时（连接 1 秒、读 2 秒这种量级），超时就抛，让消息进重试。消费链路里的"无限等待"等于自杀。

### 坑四：滚动发布把整个组抖散

现象：每次发版，lag 飙升一波，十几分钟才恢复。

怎么发现：lag 曲线和发布记录完全重合。

根因：Eager 协议下，一个实例下线就要全组停下重分；新实例再进来，又重分一次。三个实例滚动发布，等于连续三四次全停。

修法：partition.assignment.strategy 换成 CooperativeStickyAssignor，再给每个实例配 group.instance.id。这个 ID 必须每个实例唯一（用 HOSTNAME 或 Pod 名），重复了会互踢；静态成员重启后在 session.timeout.ms 内没回来，照样被踢。

### 顺带说清 CommitFailedException

它出现时，多数人的第一反应是"提交失败了，重试一下提交"。错。这句话的真实含义是：协调者已经重新分配了分区，你手里这批消息的位点提交权限没了。正确做法是按重复消息处理（靠幂等表兜住），而不是死循环重试提交。

## 五、参数怎么配：三套组合对应三种业务

**没有万能配置，只有和你的单条耗时匹配的配置。**

| 组合 | 适用场景 | 代价 |
| --- | --- | --- |
| records=500，同步处理 | 单条 10ms 以内的轻逻辑，比如纯转发 | 任何一次下游抖动都超时 |
| records=100~200，concurrency 铺满分区 | 大多数业务系统 | 需要分区数够，否则线程闲着 |
| 拉取与处理解耦 + 有界队列 | 单条 200ms 以上、下游不稳定 | 位点提交和内存队列的一致性得自己兜 |

几个明确的取舍：

- **加 concurrency 不如减 max.poll.records**。前者受分区数限制，12 个分区开 8 个线程，多出来的空转；后者对任何分区数都有效。
- **CooperativeSticky 值得换**。改一行配置，收益是发布期间不再全停。前提是所有实例一起升级，过渡期会有一次额外 rebalance。
- **静态成员要谨慎**。它省掉重启抖动，但会让"已经死掉的实例"多占位 session.timeout.ms，故障转移变慢。实例数稳定、发布频繁的场景收益最大。
- **真要 exactly-once 或流式处理，别自己写**。Kafka Streams 或 Flink 有现成的事务与状态管理；手写的幂等表只能兜住"重复入库"，兜不住聚合窗口。

## 六、总结

rebalance 不是 Kafka 的 bug，是它维持消费组一致性的代价。你能做的只有两件事：别让它频繁触发，以及让它触发时不出数据问题。

三个判断记住就行。单条处理慢就减 max.poll.records；心跳和会话超时别乱动；发布抖动就换 CooperativeStickyAssignor 加 group.instance.id。

真正让这套东西生产可用的，是那个唯一键。位点提交、重试、rebalance 三件事都会制造重复消息，只有幂等能一次解决全部。先有幂等，再谈参数。

## 参考资料

- [Apache Kafka Documentation — Consumer Configs](https://kafka.apache.org/documentation/#consumerconfigs)
- [Spring for Apache Kafka Reference](https://docs.spring.io/spring-kafka/reference/)
- [KIP-429: Kafka Consumer Incremental Rebalance Protocol](https://cwiki.apache.org/confluence/display/KAFKA/KIP-429%3A+Kafka+Consumer+Incremental+Rebalance+Protocol)
- [KIP-345: Introduce static membership protocol to reduce consumer rebalances](https://cwiki.apache.org/confluence/display/KAFKA/KIP-345%3A+Introduce+static+membership+protocol+to+reduce+consumer+rebalances)

文 / 会编程的吕洞宾
