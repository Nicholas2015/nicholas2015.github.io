---
title: RocketMQ顺序消息乱序，Java后端3步修好
date: 2026-12-03 14:08:24
tags: ["RocketMQ", "Java", "Spring Boot", "消息队列"]
categories: java
---

# RocketMQ顺序消息乱序，Java后端3步修好

> 订单服务把状态变更发到 RocketMQ，消费端却先收到「已支付」、后收到「已取消」。用户刚付完钱，订单又被改回待支付，客服电话当天被打爆。代码逐行看没毛病，问题出在顺序上：RocketMQ 默认的发送和消费，都不保证你想要的顺序。这篇把顺序消息从原理到能跑起来的代码讲透，顺带说清队列锁、失败重试、幂等兜底这三处最容易翻车的地方。

## 一、RocketMQ 顺序消息到底保证什么

结论：RocketMQ 的顺序消息只保证同一个队列（MessageQueue）内部先进先出，跨队列没有任何顺序承诺。

这句话有两个关键词，队列、内部。很多人以为「顺序消息」是个开关，打开就全局有序，实际上 RocketMQ 从来没有全局顺序这个能力，它提供的是**分区顺序**。

分区顺序的意思是：你给消息指定一个业务键，比如订单号，框架把这个键哈希到一个固定队列，同一订单的所有消息都进同一个队列，队列内天然有序，消费端再按队列逐条处理。不同订单之间互不影响，可以并行。

为什么要这么设计？因为要吞吐。一个 Topic 底下有多个队列，队列分散在不同 Broker 上，各写各的 CommitLog，写入才能并行。如果强行要求全局有序，所有消息只能挤进一个队列，写和读都变成单线程，吞吐直接掉一个量级。

顺序这件事，拆开看是三层：

| 环节 | 默认行为 | 想要有序必须做什么 |
| --- | --- | --- |
| 发送 | 轮询选队列，同一业务键可能落到不同队列 | 用 MessageQueueSelector 按业务键固定队列 |
| 存储 | 每个队列独立追加，队列内 offset 连续 | 不用改，收到哪个队列就按哪个队列的顺序 |
| 消费 | 拉一批消息，线程池并发处理 | 用 MessageListenerOrderly，单队列串行消费 |

三层里只要有一层没对齐，你看到的就是乱序。而这三层，恰好是默认配置全都没对齐的地方。

哪些业务真的需要顺序？订单状态流转、账户余额变动、库存扣减流水，这些必须。日志采集、站内信推送、数据统计，乱一点无所谓，加个幂等就够了。判断标准很简单：**后一条消息的处理逻辑，是否依赖前一条消息已经生效**。依赖就得有序，不依赖就别给自己找麻烦。

订单状态机是最典型的例子：待支付只能到已支付或已取消，已支付只能到已发货或已取消，已发货和已取消是终态。乱序会让状态机后退，比如已取消之后又来一条已支付，订单「复活」，钱和货全乱。

## 二、乱序到底发生在哪一步

结论：乱序的根因不在 RocketMQ 内部，而在生产者的选队列策略和消费者的并发模型上。

### 存储模型决定了顺序的边界

一个 Topic 在 Broker 上被切成若干个 MessageQueue，每个队列有自己的 ConsumeQueue 索引文件，记录消息在 CommitLog 里的物理位置和大小。队列内的 offset 从 0 开始连续递增，消费端按 offset 顺序拉取。

消息写入时，Broker 追加到 CommitLog，同时在对应队列的 ConsumeQueue 末尾写一条索引。队列之间没有任何关联，队列 0 的第 100 条和队列 1 的第 100 条谁先谁后，Broker 不关心，也不记录。

所以「顺序」这件事，物理上只存在于单个队列内部。

### 发送端：默认是轮询，不是哈希

调用 producer.send(msg) 时，如果没有指定队列，客户端会在本地维护一个自增计数器，每次对队列总数取模，选中一个队列发出去。这条消息和上一条消息没有任何关联。

更糟的是多实例部署。三个订单服务实例各自维护自己的计数器，同一笔订单的「创建」「支付」两条消息，很可能一个去了队列 2、一个去了队列 5。后面消费端再怎么努力，也补不回来。

要解决，就得自己接管选队列这件事。RocketMQ 提供了 MessageQueueSelector 接口：

```java
public interface MessageQueueSelector {
    MessageQueue select(List<MessageQueue> mqs, Message msg, Object arg);
}
```

框架把当前 Topic 的所有队列列表、消息本身、以及你传入的参数 arg 一起给你，你返回哪个队列，消息就进哪个队列。按订单号哈希取模是最常见的做法，同一个订单号一定命中同一个队列。

注意一个细节：取模要用 Math.floorMod 而不是 %。hashCode 可能是负数，负数取模在 Java 里还是负数，作为数组下标会直接抛异常。这种坑在生产上出过一次就够记一辈子。

### 消费端：并发消费会把队列内的顺序再打乱一次

就算发送端做对了，消息整整齐齐躺在同一个队列里，消费端默认的 MessageListenerConcurrently 依然会把顺序打乱。

并发消费的工作方式是：一次从 Broker 拉一批消息（默认 32 条），丢进线程池，20 个线程抢着处理。第 1 条消息处理慢一点，第 5 条就先完成了。业务看到的顺序，取决于线程调度，不取决于队列。

顺序消费用的是另一套实现，MessageListenerOrderly。客户端对每个队列加锁，同一队列同一时刻只有一个线程在处理，处理完一条提交一次消费进度，再取下一条。失败也不换队列，挂起当前队列一小会儿，然后重放这条消息。

这里有个容易忽略的点：顺序消费时，消费者还会向 Broker 申请队列锁（内部叫 LOCK_BATCH_MQ）。一个队列在同一时刻只能被一个消费者实例持有，这样多实例部署时，不会出现两个实例同时消费同一个队列的情况。

代价也随之而来：**顺序消费的并行度等于队列数**。Topic 只有 4 个队列，哪怕你部署 20 个实例，也只有 4 个实例在干活，其余 16 个空转。想提速只能加队列或者拆 Topic，加机器没用。

### 失败重试的路径，两种模式完全不同

并发消费失败后，客户端把消息发回 Broker 的重试主题，名字是 %RETRY% 加上消费者组名，延迟一段时间后重新投递。这条重试消息可能被分配到任意队列，也就意味着顺序彻底丢了。

顺序消费失败不这么干。消息留在原队列，消费进度不前进，挂起队列（由 suspendCurrentQueueTimeMillis 控制挂起时长），到点后重新拉同一条。重试次数用完还没成功，才进死信队列 %DLQ% 加消费者组名。

```text
生产者 --按订单号哈希--> 队列0 ─┐
生产者 --按订单号哈希--> 队列1 ─┼─> 消费者组（每队列一把锁，单线程串行）
生产者 --按订单号哈希--> 队列2 ─┘         │
                                         └─ 失败：挂起队列，原队列重放
                                            超过重试次数：进死信队列
```

理解这张图，后面所有排查都有方向了：顺序不对，先看消息是不是进了同一个队列；进了同一队列还乱，就看消费者是不是并发模式；都不乱但状态错，查幂等。

## 三、实战：一套能跑起来的顺序消息

结论：用 rocketmq-client 原生命令式 API 接入 Spring Boot，发送端指定选择器、消费端实现 MessageListenerOrderly，二十来行核心代码就能跑通。

工程结构如下，全部代码放在 com.example.orderly 包下，复制即可运行：

```text
rocketmq-orderly-demo
├── pom.xml
└── src/main
    ├── java/com/example/orderly
    │   ├── OrderApplication.java
    │   ├── OrderStatus.java
    │   ├── OrderEvent.java
    │   ├── OrderStateStore.java
    │   ├── RocketMqConfig.java
    │   ├── OrderMessageProducer.java
    │   ├── OrderMessageListener.java
    │   └── OrderDemoRunner.java
    └── resources
        └── application.yml
```

本地先起一个 NameServer 和一个 Broker：

```bash
export ROCKETMQ_HOME=/opt/rocketmq
cd /opt/rocketmq
nohup sh bin/mqnamesrv > /tmp/namesrv.log 2>&1 &
nohup sh bin/mqbroker -n 127.0.0.1:9876 > /tmp/broker.log 2>&1 &
```

Broker 默认允许自动创建 Topic，为了讲清楚队列数的作用，这里手动建一个 4 队列的 Topic：

```bash
sh bin/mqadmin updateTopic -n 127.0.0.1:9876 -c DefaultCluster -t order-status-topic -r 4 -w 4
```

### 1. pom.xml

只依赖 Web 和 RocketMQ 客户端，不引入任何序列化框架。消息体用竖线分隔的纯文本，目的是让示例不依赖额外库；生产环境换成 JSON 或 Protobuf 即可，顺序逻辑一行都不用改。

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
    <artifactId>rocketmq-orderly-demo</artifactId>
    <version>1.0.0</version>

    <properties>
        <java.version>21</java.version>
    </properties>

    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-web</artifactId>
            <version>4.2.0</version>
        </dependency>
        <dependency>
            <groupId>org.apache.rocketmq</groupId>
            <artifactId>rocketmq-client</artifactId>
            <version>5.5.1</version>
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

### 2. application.yml

四个配置项各管一件事：name-server 是 NameServer 地址，producer-group 是生产者组名（同一组内的生产者共享事务回查等能力），consumer-group 是消费者组名（重试主题和死信队列都按组名生成），topic 是业务主题。

```yaml
server:
  port: 8080

rocketmq:
  name-server: 127.0.0.1:9876
  topic: order-status-topic
  producer-group: order-orderly-producer
  consumer-group: order-orderly-consumer

logging:
  level:
    com.example.orderly: info
    org.apache.rocketmq: warn
```

### 3. OrderStatus 和 OrderEvent

状态用枚举，消息体在事件类里自带序列化和反序列化，避免在生产者、消费者各写一份解析逻辑。

```java
package com.example.orderly;

public enum OrderStatus {
    CREATED,
    PAID,
    SHIPPED,
    CANCELLED
}
```

```java
package com.example.orderly;

public class OrderEvent {

    private final String orderId;
    private final OrderStatus status;
    private final long occurredAt;

    public OrderEvent(String orderId, OrderStatus status, long occurredAt) {
        this.orderId = orderId;
        this.status = status;
        this.occurredAt = occurredAt;
    }

    public static OrderEvent parse(String body) {
        String[] parts = body.split("\\|");
        if (parts.length != 3) {
            throw new IllegalArgumentException("非法消息体: " + body);
        }
        return new OrderEvent(parts[0], OrderStatus.valueOf(parts[1]), Long.parseLong(parts[2]));
    }

    public String toBody() {
        return orderId + "|" + status.name() + "|" + occurredAt;
    }

    public String getOrderId() {
        return orderId;
    }

    public OrderStatus getStatus() {
        return status;
    }

    public long getOccurredAt() {
        return occurredAt;
    }
}
```

split 的参数是正则，竖线在正则里是「或」的意思，正则里要写成 \|，Java 源码里再转义一次写成 "\\|"。这种地方少写一个反斜杠，解析出来就是一堆空字符串，排查起来很费时间。

### 4. OrderStateStore：用状态机兜住重复和乱序

```java
package com.example.orderly;

import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;

@Component
public class OrderStateStore {

    private static final Logger log = LoggerFactory.getLogger(OrderStateStore.class);

    private static final Map<OrderStatus, Set<OrderStatus>> ALLOWED = Map.of(
            OrderStatus.CREATED, Set.of(OrderStatus.PAID, OrderStatus.CANCELLED),
            OrderStatus.PAID, Set.of(OrderStatus.SHIPPED, OrderStatus.CANCELLED),
            OrderStatus.SHIPPED, Set.of(),
            OrderStatus.CANCELLED, Set.of()
    );

    private final Map<String, OrderStatus> states = new ConcurrentHashMap<>();

    public boolean apply(OrderEvent event) {
        OrderStatus next = event.getStatus();
        OrderStatus current = states.get(event.getOrderId());

        if (current == null) {
            if (next != OrderStatus.CREATED) {
                log.warn("订单 {} 的首条消息状态是 {}，跳过", event.getOrderId(), next);
                return false;
            }
            states.put(event.getOrderId(), next);
            return true;
        }

        if (!ALLOWED.getOrDefault(current, Set.of()).contains(next)) {
            log.warn("订单 {} 从 {} 到 {} 不被允许，跳过", event.getOrderId(), current, next);
            return false;
        }

        states.put(event.getOrderId(), next);
        return true;
    }

    public OrderStatus get(String orderId) {
        return states.get(orderId);
    }
}
```

这里用 ConcurrentHashMap 只是为了让示例能独立运行。生产上换成数据库：状态字段加上乐观锁条件更新，SQL 写成 update orders set status = ? where id = ? and status = ?，影响行数为 0 就说明状态已经被改过，直接丢弃这条消息。这一条 SQL 同时解决了幂等和乱序两个问题。

### 5. RocketMqConfig：生产者和消费者

```java
package com.example.orderly;

import org.apache.rocketmq.client.consumer.DefaultMQPushConsumer;
import org.apache.rocketmq.client.exception.MQClientException;
import org.apache.rocketmq.client.producer.DefaultMQProducer;
import org.apache.rocketmq.common.consumer.ConsumeFromWhere;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration
public class RocketMqConfig {

    @Value("${rocketmq.name-server}")
    private String nameServer;

    @Value("${rocketmq.topic}")
    private String topic;

    @Value("${rocketmq.producer-group}")
    private String producerGroup;

    @Value("${rocketmq.consumer-group}")
    private String consumerGroup;

    @Bean(destroyMethod = "shutdown")
    public DefaultMQProducer orderProducer() throws MQClientException {
        DefaultMQProducer producer = new DefaultMQProducer(producerGroup);
        producer.setNamesrvAddr(nameServer);
        producer.setSendMsgTimeout(3000);
        producer.setRetryTimesWhenSendFailed(2);
        producer.start();
        return producer;
    }

    @Bean(destroyMethod = "shutdown")
    public DefaultMQPushConsumer orderConsumer(OrderMessageListener listener) throws MQClientException {
        DefaultMQPushConsumer consumer = new DefaultMQPushConsumer(consumerGroup);
        consumer.setNamesrvAddr(nameServer);
        consumer.setConsumeFromWhere(ConsumeFromWhere.CONSUME_FROM_FIRST_OFFSET);
        consumer.setConsumeThreadMin(4);
        consumer.setConsumeThreadMax(4);
        consumer.setMaxReconsumeTimes(3);
        consumer.subscribe(topic, "*");
        consumer.registerMessageListener(listener);
        consumer.start();
        return consumer;
    }
}
```

几个参数值得单独说。CONSUME_FROM_FIRST_OFFSET 表示消费者组第一次启动时从队列头部开始消费，本地演示时用它是为了不漏掉刚发的消息；生产上一般用默认的 CONSUME_FROM_LAST_OFFSET，避免历史消息把新服务冲垮。

consumeThreadMin 和 consumeThreadMax 设成一样，是为了让线程数固定。顺序消费里线程数超过了队列数没有意义，多出来的线程抢不到队列锁，只会白占资源。maxReconsumeTimes 设成 3，意思是同一条消息最多重试三次，超过就进死信，防止一条毒消息把整个队列永久卡死。

destroyMethod = "shutdown" 不能省。应用停止时如果不关闭生产者和消费者，连接不会释放，重启后偶发「消费者组已存在，但旧连接还占着队列锁」的问题。

### 6. OrderMessageProducer：把消息钉在队列上

```java
package com.example.orderly;

import java.nio.charset.StandardCharsets;

import org.apache.rocketmq.client.producer.DefaultMQProducer;
import org.apache.rocketmq.client.producer.SendResult;
import org.apache.rocketmq.common.message.Message;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

@Component
public class OrderMessageProducer {

    private static final Logger log = LoggerFactory.getLogger(OrderMessageProducer.class);

    private final DefaultMQProducer producer;
    private final String topic;

    public OrderMessageProducer(DefaultMQProducer producer,
                                @Value("${rocketmq.topic}") String topic) {
        this.producer = producer;
        this.topic = topic;
    }

    public SendResult sendStatusChange(OrderEvent event) throws Exception {
        Message message = new Message(
                topic,
                "ORDER_STATUS",
                event.getOrderId(),
                event.toBody().getBytes(StandardCharsets.UTF_8)
        );

        SendResult result = producer.send(message, (queues, msg, arg) -> {
            int index = Math.floorMod(arg.hashCode(), queues.size());
            return queues.get(index);
        }, event.getOrderId());

        log.info("发送 订单={} 状态={} 命中队列={}",
                event.getOrderId(), event.getStatus(), result.getMessageQueue().getQueueId());
        return result;
    }
}
```

选择器里的 arg 就是第三个参数传进来的订单号。同一个订单号，hashCode 相同，队列总数不变的前提下，永远命中同一个队列。消息的 keys 也设成订单号，方便后面用 mqadmin 按 key 查消息。

有一点要提醒：Topic 扩容队列数之后，哈希取模的结果会变，扩容前后的同一笔订单可能落到不同队列。所以顺序消息的 Topic，队列数在创建时就要规划好，别拍脑袋定 4 个，上线三个月发现不够再扩。

### 7. OrderMessageListener：顺序消费

```java
package com.example.orderly;

import java.nio.charset.StandardCharsets;
import java.util.List;

import org.apache.rocketmq.client.consumer.listener.ConsumeOrderlyContext;
import org.apache.rocketmq.client.consumer.listener.ConsumeOrderlyStatus;
import org.apache.rocketmq.client.consumer.listener.MessageListenerOrderly;
import org.apache.rocketmq.common.message.MessageExt;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;

@Component
public class OrderMessageListener implements MessageListenerOrderly {

    private static final Logger log = LoggerFactory.getLogger(OrderMessageListener.class);

    private final OrderStateStore stateStore;

    public OrderMessageListener(OrderStateStore stateStore) {
        this.stateStore = stateStore;
    }

    @Override
    public ConsumeOrderlyStatus consumeMessage(List<MessageExt> messages, ConsumeOrderlyContext context) {
        for (MessageExt message : messages) {
            try {
                String body = new String(message.getBody(), StandardCharsets.UTF_8);
                OrderEvent event = OrderEvent.parse(body);
                boolean applied = stateStore.apply(event);

                if (applied) {
                    log.info("[消费] 队列={} 订单={} 状态={}",
                            message.getQueueId(), event.getOrderId(), event.getStatus());
                } else {
                    log.warn("[丢弃] 队列={} 订单={} 状态={} 重复或非法",
                            message.getQueueId(), event.getOrderId(), event.getStatus());
                }
            } catch (Exception e) {
                log.error("[失败] 消息 {} 处理异常，挂起队列后重试", message.getMsgId(), e);
                context.setSuspendCurrentQueueTimeMillis(500);
                return ConsumeOrderlyStatus.SUSPEND_CURRENT_QUEUE_A_MOMENT;
            }
        }
        return ConsumeOrderlyStatus.SUCCESS;
    }
}
```

返回值只有两个选项，语义差别很大。SUCCESS 表示处理成功，提交消费进度，继续下一条；SUSPEND_CURRENT_QUEUE_A_MOMENT 表示处理失败，进度不提交，当前队列挂起指定毫秒后再重试同一条。

关键在「挂起当前队列」五个字。顺序消费的失败是阻塞式的：前面一条没成功，后面所有消息都得等着。这既是顺序的保障，也是故障的放大器。一条格式错误的毒消息，能让整个队列停摆，直到重试次数耗尽进死信。

所以生产环境一定要监控死信队列，并且给消费者的重试次数设一个合理的上限，别用默认值一直重试。

### 8. 启动类和演示入口

```java
package com.example.orderly;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.ApplicationArguments;
import org.springframework.boot.ApplicationRunner;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class OrderApplication implements ApplicationRunner {

    private static final Logger log = LoggerFactory.getLogger(OrderApplication.class);

    private final OrderMessageProducer producer;

    public OrderApplication(OrderMessageProducer producer) {
        this.producer = producer;
    }

    public static void main(String[] args) {
        SpringApplication.run(OrderApplication.class, args);
    }

    @Override
    public void run(ApplicationArguments args) throws Exception {
        long now = System.currentTimeMillis();

        producer.sendStatusChange(new OrderEvent("A1001", OrderStatus.CREATED, now));
        producer.sendStatusChange(new OrderEvent("A1001", OrderStatus.PAID, now + 1));
        producer.sendStatusChange(new OrderEvent("A1001", OrderStatus.SHIPPED, now + 2));

        producer.sendStatusChange(new OrderEvent("A1002", OrderStatus.CREATED, now));
        producer.sendStatusChange(new OrderEvent("A1002", OrderStatus.CANCELLED, now + 1));

        log.info("5 条消息发送完毕");
    }
}
```

运行 mvn spring-boot:run，控制台会先打印五条发送日志，同一订单的 queueId 完全相同；随后打印消费日志，A1001 的三条状态严格按创建、支付、发货的顺序出现。把 send 换成普通轮询、或者把监听器换成 MessageListenerConcurrently，再多跑几次，就能看到乱序长什么样。

## 四、踩坑：顺序消息最常见的四个故障

结论：顺序消息出问题，九成集中在发送方式、消费模式、毒消息阻塞、队列迁移这四件事上，按这个顺序排查最快。

### 现象一：同一订单的消息落在不同队列

排查动作：看发送日志里的 queueId，或者用 mqadmin 按消息 ID 查。

```bash
sh bin/mqadmin queryMsgById -n 127.0.0.1:9876 -i 7F00000100002A9F0000000000000001
```

返回结果里有 queueId 字段，两条消息的 queueId 不一样，就实锤了。根因通常是用了 producer.send(msg) 而不是带选择器的重载，或者业务键传错，比如传了消息 ID 而不是订单号。还有一种情况：发送时用了异步线程池，同一订单的消息被不同线程并发发出，到达顺序本身就不对。

修复就是统一走选择器，并且保证同一业务键的发送是串行的。如果业务上确实需要并发发送，那就得在消息体里带上版本号或时间戳，让消费端能判断新旧。

### 现象二：发送对了，消费还是乱

排查动作：看消费者注册的是哪个监听器接口。MessageListenerConcurrently 是并发，MessageListenerOrderly 才是顺序。

这个错误特别隐蔽，因为代码能编译、能启动、平时量小的时候看不出问题。压测一上，线程池并发处理，顺序立刻崩。还有一种变体：监听器实现的是 Orderly，但消费逻辑里自己开了线程池异步处理，等于又把顺序拆了。顺序消费的处理逻辑必须是同步的、阻塞的。

### 现象三：某个队列的消费进度卡住不动

排查动作：看消费进度里的堆积量（diff）是不是只涨不降，而且集中在某几个队列。

```bash
sh bin/mqadmin consumerProgress -n 127.0.0.1:9876 -g order-orderly-consumer
```

输出里每个队列一行，diff 是堆积条数。如果 diff 一直涨、消费 TPS 是 0，同时应用日志里刷「处理异常，挂起队列后重试」，那就是毒消息把队列堵死了。

根因通常有三类：消息体格式不对，解析直接抛异常；依赖的下游服务挂了，每次调用都超时；代码里有空指针，特定数据才触发。前两类靠修数据或恢复下游，第三类只能改代码发版。

应急手段是把这条消息转到死信或者人工处理队列，让队列先动起来。长期手段是给消费者加异常分类：可重试的异常返回挂起，不可重试的异常（比如反序列化失败）直接记录并返回 SUCCESS，把毒消息放过去，别让它绑架整个队列。

```bash
sh bin/mqadmin topicList -n 127.0.0.1:9876 | grep DLQ
```

死信队列的名字是 %DLQ% 加消费者组名，里面的消息需要人工消费或者写个补偿任务处理。

### 现象四：发版重启后出现重复消费

排查动作：对比消费日志，同一个 msgId 出现两次，且时间点落在实例重启前后。

根因是 Rebalance。消费者实例下线或上线，队列会重新分配，新接手的实例从上次提交的 offset 开始拉。如果旧实例处理完但还没来得及提交进度就被杀掉，这批消息会被重放。

顺序消息也逃不掉这个问题，因为消费进度的提交和业务处理不是原子的。唯一的解法是幂等：状态机的条件更新、数据库唯一索引、Redis 的 setnx，三选一，别指望 MQ 给你 exactly once。

RocketMQ 保证的是 at least once，这条底线要刻在脑子里。

## 五、顺序消息的选型与性能边界

结论：只有「后一条依赖前一条」的业务才值得上顺序消息，其余场景用并发消费加幂等，吞吐高一个量级。

| 方案 | 顺序粒度 | 并行度 | 适用场景 |
| --- | --- | --- | --- |
| RocketMQ 分区顺序 | 单队列内 | 等于队列数 | 订单状态、账户流水 |
| RocketMQ 全局顺序 | 单 Topic | 1 | 几乎不用，吞吐太低 |
| Kafka 分区顺序 | 单 Partition 内 | 等于分区数 | 日志、事件流 |
| RabbitMQ 单队列 | 单队列 | 1 个消费者 | 量小、强顺序 |

全局顺序的做法是把 Topic 的读写队列都设成 1，所有消息排一队。听起来很美好，实际是自废武功：写入、拉取、消费全部串行，吞吐被单机单队列锁死。除了极少数对账场景，我都不建议。

顺序消费的吞吐上限很直白：队列数乘以单队列的处理速度。队列数是 4，单队列每秒处理 2000 条，整个消费者组就是每秒 8000 条，加到 40 个实例也一样。想扩容只有两条路：加队列（注意哈希会漂移），或者按业务维度拆 Topic。

如果业务能接受「最终有序」，还有个更划算的做法：并发消费，消费端按订单号做内存排队或者状态机校验，乱序到达的消息直接丢弃或者暂存。吞吐上去了，代价是逻辑复杂一点。

我的建议很明确：能用幂等解决的问题，别用顺序消息解决。顺序消息是最后的手段，不是第一选择。

## 六、总结

RocketMQ 的顺序消息，本质是把「有序」这个需求压缩到单个队列内，用并行度换正确性。

落地就三件事：发送端用 MessageQueueSelector 按业务键固定队列，消费端实现 MessageListenerOrderly 单队列串行，业务端用状态机或唯一索引做幂等兜底。三件事缺一件，顺序就是薛定谔的。

还有两个数字要提前想清楚：队列数决定并行度上限，重试次数决定毒消息能堵多久。这两个参数在创建 Topic 和写消费者的时候定下来，后面再改成本都不低。

真出问题了，按「队列对不对、监听器对不对、进度动不动、是不是刚重启」这个顺序查，基本四步之内能定位。

## 参考资料

- [RocketMQ 顺序消息官方文档](https://rocketmq.apache.org/zh/docs/featureBehavior/03fifomessage/)
- [Apache RocketMQ 官方文档](https://rocketmq.apache.org/docs/)

文 / 会编程的吕洞宾
