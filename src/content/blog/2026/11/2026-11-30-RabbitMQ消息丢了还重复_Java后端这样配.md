---
title: RabbitMQ消息丢了还重复_Java后端这样配
date: 2026-11-30 16:26:57
tags: ["Java", "RabbitMQ", "Spring Boot"]
categories: java
---

# RabbitMQ消息丢了还重复_Java后端这样配

> 订单支付成功，消息发出去，库存却没扣；翻日志，发送那行没有任何报错。更邪门的是，库存偶尔还会扣两次。消息到底丢在哪一段、又为什么会重复，加日志是查不出来的——得先弄明白 confirm、return、ack 这三道关口各管什么。这篇文章用一个能跑的最小工程，把可靠投递和幂等消费一次配好，Spring Boot 代码照抄就能跑。

## 一、RabbitMQ 消息丢失和重复消费，问题到底出在哪

一条消息从生产者到消费者，要跨过两个边界：生产者到 broker，broker 到消费者。丢和重，都发生在这两段路上。

先看丢消息。下面四个位置，每一个都能让消息悄无声息地消失：

1. **生产者发出去了，broker 没收到。** 网络闪断、broker 正在重启，客户端把字节写进 socket 就返回了。代码认为发送成功，实际消息根本没到。没开 publisher confirm 的话，你永远不会知道。
2. **broker 收到了，但没路由到任何队列。** 交换机名写错、路由键拼错、绑定没建，消息到了交换机就被丢掉。生产者照样收到"收到"的回执，因为 broker 确实收到了。
3. **broker 收到了，也在内存里排队了，但没落盘。** 队列不是持久化的，或者消息本身没设持久化，broker 一重启，内存里的消息全没。
4. **消费者拿到了，业务没做完就确认了。** 用了自动 ack，消息一到客户端就从 broker 删除，此时业务代码抛异常、进程被 kill，消息既没处理也没了。

再看重复。重复同样有三个常见来源：

- 消费者处理完了，ack 在回程路上丢了，broker 认为你没消费，重新投递。
- 消费者处理时间太长，连接心跳超时，broker 把消息判给别的消费者。
- 生产端调用超时后自己重试，同一条业务消息发了两遍。

所以别指望 RabbitMQ 给你端到端 exactly-once。它提供的能力是 at-least-once：尽量不丢，但可能重复。工程上的目标只有一句话——**先保证不丢，再让重复无害**。

拿快递打个比方：publisher confirm 是寄件回执，证明网点收下了；return 是"地址写错了，件退回来"；ack 是收件人签收单；幂等则是"同一个包裹送两次，仓库只入库一次"。四件事各管一段，缺一段链路就有洞。

## 二、confirm、return、ack、幂等：RabbitMQ 可靠投递原理

可靠投递不是一个开关，而是四件事各就各位：confirm 管生产者到 broker，return 管路由，持久化管 broker 落盘，ack 管 broker 到消费者。下面逐个拆开。

### 2.1 publisher confirm：broker 到底收没收到

confirm 的本质是 broker 对每条消息回一张回执。生产者把消息发到 channel 上，broker 处理完回一个 basic.ack；如果 broker 自己出了问题（比如队列不存在且无法路由、内部错误），回 basic.nack。客户端按 channel 上的消息序号把回执和原消息对上。

Spring Boot 里由 `spring.rabbitmq.publisher-confirm-type` 控制，三个取值差别很大：

- `none`：不开确认，发出去就不管了，性能最好，可靠性最差。
- `simple`：开启确认，但只能通过 `waitForConfirms()` 同步等待。发一批、等一批，吞吐会被拖死，适合批处理脚本，不适合在线接口。
- `correlated`：开启确认，并且允许发送时带上 `CorrelationData`，broker 回执回来时能拿到你塞进去的业务标识。线上就用这个。

确认是异步的。发送方法返回时消息还在路上，回调可能几十毫秒后才执行。所以"发送成功"这四个字，只能写在 confirm 回调里，不能写在 `convertAndSend` 后面。

收到 nack 怎么办？重发。重发就意味可能重复，这就是消费端必须做幂等的根本原因。可靠和幂等是一对，拆开单独做，等于白做。

### 2.2 return：交换机收到了，不等于队列收到了

这是最容易误判的一段。消息到了交换机，但没有任何队列和它绑定的路由键匹配，交换机会直接把消息丢弃。此时 broker 依然回 confirm ack——因为从 broker 的角度，它确实收到了。

要拿到"路由失败"的通知，必须同时满足两个条件：发送时 `mandatory` 为 true，并且注册了 returns 回调。满足后，交换机会把消息退回给生产者，回调里带着交换机名、路由键和失败原因。

一句话记住：**confirm 证明到了 broker，return 证明进了队列，两个都要有**。只开 confirm，路由键写错这种低级错误能瞒你到上线对账。

### 2.3 持久化：broker 重启不丢消息的三个开关

持久化要三个地方同时打开，少一个都白搭：

1. 交换机 durable=true。
2. 队列 durable=true。
3. 消息投递模式设为 PERSISTENT（deliveryMode=2）。

队列持久化但消息不持久，重启后队列还在、消息没了，这种组合最坑，因为管理台上看不出异常。

还要清楚持久化的边界：它保证的是 broker 正常重启后消息还在，不保证 broker 磁盘损坏、不保证消息落盘前机器断电。真要扛节点故障，用 quorum queue（基于 Raft 复制），它才是 RabbitMQ 里的高可用方案，老的镜像队列已经被移除。

### 2.4 ack 与 prefetch：消费者什么时候算处理完

Spring Boot 的 `spring.rabbitmq.listener.simple.acknowledge-mode` 有三个值，行为完全不同：

- `none`：客户端自动 ack。消息一到消费者就被 broker 删除，业务代码后面干什么都没用。只适合允许丢的日志、埋点。
- `auto`：容器在监听方法正常返回后帮你 ack，方法抛异常则 reject。默认值，省事，但"业务写库成功、方法返回前进程挂了"依然会丢。
- `manual`：ack 完全由你控制，处理成功调 `basicAck`，失败调 `basicNack`。要可靠，选这个。

prefetch 是每个消费者允许持有的未确认消息上限。默认 250，业务消费偏大：一个消费者可能囤 250 条在本地内存，它一挂，这些消息全部重投，别的消费者瞬间被压垮。业务队列一般设 20 以内，让消息均匀分给多个实例。

手动 ack 有个硬规矩：**每一条消息，无论成功失败，都必须有且只有一次 ack 或 nack**。失败后 `basicNack(tag, false, true)` 把消息放回队列，看起来很方便，实际上容易死循环——这条消息注定处理失败，回去又被投过来，CPU 空转、日志刷屏。失败就该 `requeue=false`，进死信队列，人工或定时任务再处理。

### 2.5 幂等：重复避免不了，就让它无害

at-least-once 意味着重复一定会发生，区别只是频率。消费端幂等的标准做法是去重表：用消息的唯一 ID 建唯一索引，处理前先插入一条消费记录，插入成功才执行业务，插入冲突说明处理过了，直接 ack。

顺序很关键：**去重记录和业务操作要在同一个事务里，事务提交之后再 ack**。先 ack 再写库，进程一挂消息就丢了；业务写完但去重记录没提交就 ack，重投时又会再扣一次。

去重表不能无限长，按创建时间定期清理（比如保留 7 天），或者按月分表。消息 ID 建议用业务单号，别用随机 UUID，出问题时能直接对上业务。

## 三、实战：Spring Boot 整合 RabbitMQ 可靠投递完整代码

这个工程只做一件事：下单接口发一条消息，消费者扣减库存。重点不在业务，在于每一段都加了确认、失败有去处、重复不出错。

工程一共 8 个文件，目录结构如下：

```text
rabbitmq-reliable-demo
├── pom.xml
└── src/main
    ├── java/com/example/rabbitmq
    │   ├── RabbitReliableApplication.java
    │   ├── config/RabbitConfig.java
    │   ├── producer/OrderMessageProducer.java
    │   ├── consumer/OrderConsumer.java
    │   └── web/OrderController.java
    └── resources
        ├── application.yml
        └── schema.sql
```

动手前先把两个依赖服务拉起来。RabbitMQ 用官方镜像，管理台端口 15672；MySQL 建一个库：

```bash
docker run -d --name rabbitmq -p 5672:5672 -p 15672:15672 rabbitmq:4-management
mysql -uroot -p -e "CREATE DATABASE IF NOT EXISTS mq_demo DEFAULT CHARACTER SET utf8mb4"
```

### 3.1 pom.xml：依赖版本写全

父工程继承 Spring Boot 的 starter-parent，编译级别在 properties 里设置。`spring-boot-starter-amqp` 负责 RabbitMQ 客户端和监听容器，`spring-boot-starter-jdbc` 加 MySQL 驱动负责去重表。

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
    <artifactId>rabbitmq-reliable-demo</artifactId>
    <version>1.0.0</version>
    <name>rabbitmq-reliable-demo</name>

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
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-amqp</artifactId>
            <version>4.2.0</version>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-jdbc</artifactId>
            <version>4.2.0</version>
        </dependency>
        <dependency>
            <groupId>com.mysql</groupId>
            <artifactId>mysql-connector-j</artifactId>
            <version>26.10.0</version>
            <scope>runtime</scope>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-test</artifactId>
            <version>4.2.0</version>
            <scope>test</scope>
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

### 3.2 application.yml：确认、手动 ack、prefetch 一次配齐

这几行配置是整篇文章的骨架。`publisher-confirm-type: correlated` 打开异步确认，`publisher-returns: true` 打开路由失败退回，`acknowledge-mode: manual` 把 ack 权交给我们自己，`prefetch: 20` 限制每个消费者手里的未确认消息数。

```yaml
server:
  port: 8080

spring:
  application:
    name: rabbitmq-reliable-demo
  rabbitmq:
    host: localhost
    port: 5672
    username: guest
    password: guest
    virtual-host: /
    publisher-confirm-type: correlated
    publisher-returns: true
    template:
      mandatory: true
    listener:
      simple:
        acknowledge-mode: manual
        prefetch: 20
        concurrency: 2
        max-concurrency: 4
        default-requeue-rejected: false
  datasource:
    url: jdbc:mysql://localhost:3306/mq_demo?useUnicode=true&characterEncoding=utf8&serverTimezone=Asia/Shanghai
    username: root
    password: root
    driver-class-name: com.mysql.cj.jdbc.Driver
  sql:
    init:
      mode: always
      schema-locations: classpath:schema.sql
```

### 3.3 schema.sql：去重表和库存表

去重表的关键是 `uk_message_consumer` 这个唯一索引，它才是幂等的底气。`INSERT IGNORE` 撞上唯一键时返回 0 行，代码据此判断"这条消息处理过了"。

```sql
CREATE TABLE IF NOT EXISTS mq_consume_log (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    message_id VARCHAR(64) NOT NULL,
    consumer VARCHAR(64) NOT NULL,
    payload VARCHAR(512) NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uk_message_consumer (message_id, consumer)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS stock (
    sku_id BIGINT PRIMARY KEY,
    quantity INT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT INTO stock (sku_id, quantity) VALUES (1001, 100)
ON DUPLICATE KEY UPDATE quantity = quantity;
```

### 3.4 RabbitConfig：声明交换机、队列、死信，并挂上两个回调

交换机、队列、绑定、死信队列都在这里声明。`order.queue` 通过 `x-dead-letter-exchange` 指向死信交换机，消费失败的消息不会消失，会进 `order.dead.queue`。

`RabbitTemplate` 这里自己 new 一个，目的是挂 confirm 和 returns 两个回调。日志里能清楚看到 broker 是否确认、消息是否路由失败。

```java
package com.example.rabbitmq.config;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.amqp.core.Binding;
import org.springframework.amqp.core.BindingBuilder;
import org.springframework.amqp.core.DirectExchange;
import org.springframework.amqp.core.Queue;
import org.springframework.amqp.core.TopicExchange;
import org.springframework.amqp.rabbit.connection.ConnectionFactory;
import org.springframework.amqp.rabbit.core.RabbitTemplate;
import org.springframework.amqp.rabbit.annotation.EnableRabbit;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

import java.util.HashMap;
import java.util.Map;

@Configuration
@EnableRabbit
public class RabbitConfig {

    private static final Logger log = LoggerFactory.getLogger(RabbitConfig.class);

    public static final String ORDER_EXCHANGE = "order.exchange";
    public static final String ORDER_QUEUE = "order.queue";
    public static final String ORDER_ROUTING_KEY = "order.created";

    public static final String ORDER_DLX = "order.dlx";
    public static final String ORDER_DEAD_QUEUE = "order.dead.queue";
    public static final String ORDER_DEAD_ROUTING_KEY = "order.dead";

    @Bean
    public TopicExchange orderExchange() {
        return new TopicExchange(ORDER_EXCHANGE, true, false);
    }

    @Bean
    public Queue orderQueue() {
        Map<String, Object> args = new HashMap<>();
        args.put("x-dead-letter-exchange", ORDER_DLX);
        args.put("x-dead-letter-routing-key", ORDER_DEAD_ROUTING_KEY);
        return new Queue(ORDER_QUEUE, true, false, false, args);
    }

    @Bean
    public Binding orderBinding(Queue orderQueue, TopicExchange orderExchange) {
        return BindingBuilder.bind(orderQueue).to(orderExchange).with(ORDER_ROUTING_KEY);
    }

    @Bean
    public DirectExchange orderDlx() {
        return new DirectExchange(ORDER_DLX, true, false);
    }

    @Bean
    public Queue orderDeadQueue() {
        return new Queue(ORDER_DEAD_QUEUE, true, false, false);
    }

    @Bean
    public Binding orderDeadBinding(Queue orderDeadQueue, DirectExchange orderDlx) {
        return BindingBuilder.bind(orderDeadQueue).to(orderDlx).with(ORDER_DEAD_ROUTING_KEY);
    }

    @Bean
    public RabbitTemplate rabbitTemplate(ConnectionFactory connectionFactory) {
        RabbitTemplate template = new RabbitTemplate(connectionFactory);
        template.setMandatory(true);
        template.setConfirmCallback((correlationData, ack, cause) -> {
            String id = correlationData != null ? correlationData.getId() : "unknown";
            if (ack) {
                log.info("broker 已确认收到消息 id={}", id);
            } else {
                log.error("broker 拒收消息 id={} cause={}", id, cause);
            }
        });
        template.setReturnsCallback(returned -> log.error(
                "消息没有路由到任何队列 exchange={} routingKey={} replyText={}",
                returned.getExchange(), returned.getRoutingKey(), returned.getReplyText()));
        return template;
    }
}
```
### 3.5 OrderMessageProducer：发消息时带上业务 ID 和持久化标记

发送方法把订单号同时用作消息体和 `messageId`，后面消费端去重、查日志都靠它。`CorrelationData` 里也塞订单号，confirm 回调打日志时能直接看到是哪一单。

```java
package com.example.rabbitmq.producer;

import com.example.rabbitmq.config.RabbitConfig;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.amqp.core.MessageDeliveryMode;
import org.springframework.amqp.core.MessageProperties;
import org.springframework.amqp.rabbit.connection.CorrelationData;
import org.springframework.amqp.rabbit.core.RabbitTemplate;
import org.springframework.stereotype.Component;

@Component
public class OrderMessageProducer {

    private static final Logger log = LoggerFactory.getLogger(OrderMessageProducer.class);

    private final RabbitTemplate rabbitTemplate;

    public OrderMessageProducer(RabbitTemplate rabbitTemplate) {
        this.rabbitTemplate = rabbitTemplate;
    }

    public void sendOrderCreated(String orderId) {
        String payload = "ORDER_CREATED:" + orderId;
        CorrelationData correlationData = new CorrelationData(orderId);
        rabbitTemplate.convertAndSend(
                RabbitConfig.ORDER_EXCHANGE,
                RabbitConfig.ORDER_ROUTING_KEY,
                payload,
                message -> {
                    MessageProperties properties = message.getMessageProperties();
                    properties.setMessageId(orderId);
                    properties.setDeliveryMode(MessageDeliveryMode.PERSISTENT);
                    properties.setContentEncoding("UTF-8");
                    properties.setContentType(MessageProperties.CONTENT_TYPE_TEXT_PLAIN);
                    return message;
                },
                correlationData);
        log.info("消息已交给 RabbitTemplate，等待 broker 确认 orderId={}", orderId);
    }
}
```

### 3.6 OrderConsumer：先落库再提交，提交成功才 ack

消费端是整篇文章的重点。`TransactionTemplate` 把"写去重记录 + 扣库存"包成一个事务，事务提交成功之后才 `basicAck`。任何一步抛异常，事务回滚，消息 `basicNack` 进死信队列。

这样处理带来两个结果：进程在 ack 前挂掉，消息会重投，但去重表挡住了重复扣减；业务失败的消息不会反复回队列空转，而是集中到死信队列。

```java
package com.example.rabbitmq.consumer;

import com.example.rabbitmq.config.RabbitConfig;
import com.rabbitmq.client.Channel;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.amqp.core.Message;
import org.springframework.amqp.rabbit.annotation.RabbitListener;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.IOException;
import java.nio.charset.StandardCharsets;

@Component
public class OrderConsumer {

    private static final Logger log = LoggerFactory.getLogger(OrderConsumer.class);
    private static final String CONSUMER_NAME = "order-stock";

    private final JdbcTemplate jdbcTemplate;
    private final TransactionTemplate transactionTemplate;

    public OrderConsumer(JdbcTemplate jdbcTemplate, PlatformTransactionManager transactionManager) {
        this.jdbcTemplate = jdbcTemplate;
        this.transactionTemplate = new TransactionTemplate(transactionManager);
    }

    @RabbitListener(queues = RabbitConfig.ORDER_QUEUE)
    public void onOrderCreated(Message message, Channel channel) throws IOException {
        long deliveryTag = message.getMessageProperties().getDeliveryTag();
        String messageId = message.getMessageProperties().getMessageId();
        String body = new String(message.getBody(), StandardCharsets.UTF_8);

        if (messageId == null || messageId.isBlank()) {
            log.error("消息缺少 messageId，直接拒绝 body={}", body);
            channel.basicNack(deliveryTag, false, false);
            return;
        }

        try {
            Boolean firstTime = transactionTemplate.execute(status -> {
                int inserted = jdbcTemplate.update(
                        "INSERT IGNORE INTO mq_consume_log(message_id, consumer, payload) VALUES (?, ?, ?)",
                        messageId, CONSUMER_NAME, body);
                if (inserted == 0) {
                    return Boolean.FALSE;
                }
                int updated = jdbcTemplate.update(
                        "UPDATE stock SET quantity = quantity - 1 WHERE sku_id = ? AND quantity > 0",
                        1001L);
                if (updated == 0) {
                    throw new IllegalStateException("库存不足，sku_id=1001");
                }
                return Boolean.TRUE;
            });

            channel.basicAck(deliveryTag, false);
            if (Boolean.TRUE.equals(firstTime)) {
                log.info("消费成功 messageId={} body={}", messageId, body);
            } else {
                log.info("重复消息，已跳过 messageId={}", messageId);
            }
        } catch (Exception e) {
            log.error("消费失败，转入死信队列 messageId={}", messageId, e);
            channel.basicNack(deliveryTag, false, false);
        }
    }
}
```

### 3.7 OrderController 与启动类

一个 POST 接口负责触发。订单号直接当路径参数，生产环境换成真实下单逻辑即可，发送消息的写法不变。

```java
package com.example.rabbitmq.web;

import com.example.rabbitmq.producer.OrderMessageProducer;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.util.Map;

@RestController
@RequestMapping("/orders")
public class OrderController {

    private final OrderMessageProducer producer;

    public OrderController(OrderMessageProducer producer) {
        this.producer = producer;
    }

    @PostMapping("/{orderId}")
    public Map<String, String> create(@PathVariable String orderId) {
        producer.sendOrderCreated(orderId);
        return Map.of("orderId", orderId, "status", "accepted");
    }
}
```

```java
package com.example.rabbitmq;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class RabbitReliableApplication {

    public static void main(String[] args) {
        SpringApplication.run(RabbitReliableApplication.class, args);
    }
}
```

跑起来之后，连续 POST 同一个订单号三次：

```bash
curl -X POST http://localhost:8080/orders/10001
curl -X POST http://localhost:8080/orders/10001
curl -X POST http://localhost:8080/orders/10001
```

预期结果：日志里三条"broker 已确认"，消费端一条"消费成功"、两条"重复消息"，`stock.quantity` 只减 1。这就是 at-least-once 加幂等的完整闭环。

## 四、RabbitMQ 消息丢失与重复消费的 4 个真实坑

下面四个现场，都是配了 confirm 和手动 ack 之后仍然会踩的。每个都按"现象、怎么查、根因、修法"拆开讲。

**坑一：应用一启动就报 406 PRECONDITION_FAILED**

现象：服务启动失败，日志里一大段 `reply-code=406, reply-text=PRECONDITION_FAILED - inequivalent arg x-dead-letter-exchange for queue order.queue`。

怎么查：`rabbitmqctl list_queues name arguments` 看线上队列的真实参数，或者打开管理台 Queues 页看 Arguments 一栏。

根因：队列已经存在，RabbitMQ 不允许修改已存在队列的参数。你给 `order.queue` 新加了死信交换机，代码声明参数和线上旧队列对不上，broker 直接拒绝创建。

修法：改队列名，新建一个队列并做消息迁移，这是最安全的做法；测试环境可以 `rabbitmqctl delete_queue order.queue` 删掉重建。生产环境不要靠代码硬声明队列参数，用 policy 配死信，代码只负责收发。

**坑二：confirm 全是成功，队列里一条消息都没有**

现象：生产端日志刷"broker 已确认收到消息"，但消费端一条都没收到，管理台上 `order.queue` 的 Ready 一直是 0。

怎么查：`rabbitmqctl list_bindings` 看交换机和队列的绑定关系；`rabbitmqctl list_exchanges name type` 确认交换机存在。打开 returns 回调后，日志会直接打印路由失败的 exchange 和 routingKey。

根因：路由键写错、绑定没建，消息到了交换机就被丢弃。confirm 只证明 broker 收到了消息，不证明消息进了队列。

修法：`publisher-returns: true` 加 `mandatory: true`，实现 `ReturnsCallback` 并接入告警；启动时用 `RabbitAdmin` 声明绑定；关键链路再加一道对账，发送后几秒查业务表，没落地就补偿。

**坑三：消息全卡在 unacked，消费者像死了一样**

现象：管理台 Ready=0、Unacked 几百，消费者进程活着但不再处理新消息；重启消费者，消息瞬间全部重投，下游被打崩。

怎么查：`rabbitmqctl list_queues name messages_ready messages_unacknowledged consumers`，如果 unacked 持续上涨、consumers 数量正常，基本就是这个坑；`rabbitmqctl list_consumers` 还能看到每个消费者的 prefetch。

根因：手动 ack 模式下有分支没 ack 也没 nack，比如异常被 catch 后吞掉、慢 SQL 卡住线程。broker 认为这些消息还在处理中，prefetch 窗口被占满，新消息不再投递。

修法：`try/catch` 里所有分支都必须 ack 或 nack；prefetch 降到 20 以内；给消费方法加耗时监控，超过阈值就告警。一条消息拖死一个消费者，本质是并发模型没设边界。

**坑四：同一个订单扣了两次库存**

现象：库存比订单少，日志里同一个 `messageId` 出现两次，第二次的消息属性 `redelivered=true`。

怎么查：消费入口把 `messageId` 和 `redelivered` 打出来；对账 SQL 按 `message_id` 分组，`count(*) > 1` 的就是重复消费。

根因：消费成功、ack 在回程丢了，或者消费者在 ack 前被 kill，broker 判定消费失败并重投；消费端没有幂等，业务被做了两遍。

修法：去重表唯一键加事务提交后再 ack，本文代码就是这套；业务 SQL 再带状态条件（`where status = 0`）做第二道保险。幂等要做在业务侧，不要指望 MQ 帮你拦住重复。

## 五、RabbitMQ、Kafka、RocketMQ 可靠消息选型对比

三个都能做可靠消息，但擅长的地方不一样。选型看消息量、延迟要求和团队运维能力，不是看谁功能多。

| 维度 | RabbitMQ | Kafka | RocketMQ |
| --- | --- | --- | --- |
| 单机吞吐 | 万级到十万级 | 百万级 | 十万级 |
| 延迟 | 毫秒级，低 | 毫秒到几十毫秒 | 毫秒级 |
| 路由能力 | 强，exchange 加 routingKey 很灵活 | 弱，只有 topic 和分区 | 中等，topic 加 tag |
| 可靠机制 | confirm、return、手动 ack、死信 | 副本加手动提交 offset | 同步刷盘、事务消息、重试队列 |
| 典型场景 | 订单、库存、任务分发 | 日志、埋点、流处理 | 电商交易、顺序消息、延迟消息 |
| 运维成本 | 低，单机就能跑 | 高，依赖 ZooKeeper 或 KRaft | 中高，组件多 |

我的态度很直接：业务消息、量在十万级以内，选 RabbitMQ，路由灵活、延迟低、出问题好查。数据管道、日志采集这种百万级吞吐，选 Kafka。需要事务消息、延迟消息，且团队有中间件运维能力，再看 RocketMQ。

还有一个反常识的点：别用 RabbitMQ 的 `txSelect` 事务模式做可靠投递。它是同步的，一条消息一次往返，吞吐掉一个数量级。confirm 加消费端幂等，才是正确姿势。

高可用方面，RabbitMQ 现在用 quorum queue 替代了镜像队列。声明时把队列参数加上 `x-queue-type=quorum`，三个节点起步，靠 Raft 复制保证单节点挂掉不丢消息。quorum queue 不支持 exclusive 和 auto-delete，声明前先确认业务不需要这两个特性。

## 六、把可靠性当成一条链路，而不是一个配置

消息可靠性从来不是加一行配置就完事。它是四个关口串起来的一条链：生产者 confirm 确认到达，return 确认路由，持久化确认落盘，消费者手动 ack 确认处理完成。任何一环缺失，前面做得再足也会漏。

重复则是这条链的固有属性。at-least-once 的世界里，重投是常态，不是异常。消费端的去重表加事务提交后 ack，才是把"可能重复"变成"重复无害"的关键。

排查顺序也固定下来：先看 confirm 日志确认消息到了 broker，再看绑定确认路由成功，再看队列的 Ready 和 Unacked 确认消费进度，再按 messageId 查去重表确认是否重复。四步走完，问题基本就锁定了。

消息可以重复，库存不能扣两次。这句话想明白，可靠投递的坑就踩得差不多了。

## 参考资料

- [RabbitMQ Reliability Guide](https://www.rabbitmq.com/docs/reliability)
- [Publisher Confirms](https://www.rabbitmq.com/docs/confirms)
- [Consumer Acknowledgements and Publisher Confirms](https://www.rabbitmq.com/docs/acknowledgement)
- [Quorum Queues](https://www.rabbitmq.com/docs/quorum-queues)
- [Spring AMQP Reference](https://docs.spring.io/spring-amqp/reference/)
- [Spring Boot Common Application Properties](https://docs.spring.io/spring-boot/appendix/application-properties/index.html)

文 / 会编程的吕洞宾
