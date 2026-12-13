---
title: Spring AI监控_大模型token账算清
date: 2026-12-01 20:56:14
tags: ["AI", "Spring AI", "Micrometer", "可观测性"]
categories: ai
---

# Spring AI监控_大模型token账算清

> AI 功能上线第一个月，账单从 300 涨到 4000。老板问钱花在哪，日志里只有一行「调用模型成功」。哪个接口最贵、慢在排队还是慢在模型、429 几次，全靠猜。自己埋点又怕把 prompt 塞进指标，把 Prometheus 撑爆。其实 Spring AI 连向量库都产出了标准 observation，缺的只是接到 Micrometer。这篇把链路接通，顺带把每个场景的 token 账算清。

## 一、这个问题到底是什么

AI 应用监控真正难的，是三个很具体的问题没人能回答：花了多少 token、时间耗在哪一段、失败长什么样。这三件事日志都答不好，而 Spring AI 其实已经把原始数据采集好了。

### 三个必须回答的问题

1. **成本**：token 是计费单位，输入和输出单价不同，命中缓存的价格又不一样。不按接口、按模型拆开统计，月底只能看着总数发呆。
2. **延迟**：一次 `call()` 的耗时 = advisor 链 + 模型生成 + 可能触发的工具调用 + 检索。只看总耗时，你判断不了该换模型还是该优化 RAG。
3. **失败**：限流 429、网关超时、内容被过滤、工具参数解析失败。这些错误必须能按模型和场景聚合，否则排查只能等用户来截图。

### 日志为什么不够用

日志是文本流。能用 grep 找单次请求，但算不出「过去一小时某个模型输入 token 的 P95」，也没法在 Grafana 上画趋势。更麻烦的是，为了排查把 prompt 打进日志，等于把用户原文写进磁盘，合规上过不去。

指标解决的是聚合问题：同样的数据按标签分组，随时能出曲线和排行。

### Spring AI 已经埋好了观察点

Spring AI 在 ChatClient、Advisor、ChatModel、EmbeddingModel、VectorStore 上都挂了 observation。observation 直译是「观察」，你可以把它理解成一张计时卡片：开始记一笔、结束记一笔、抛异常再记一笔，卡片上还挂着几个键值对。

Micrometer 是 Java 世界的仪表盘标准接口。你接上它，Prometheus 负责拉数据，Grafana 负责画图，以后换监控后端不用改业务代码。

说白了：摄像头框架已经替你装好了，你只是还没接显示器。

### 自建埋点 vs 接框架既有 observation

| 对比项 | 自己写切面埋点 | 接 Spring AI observation |
| --- | --- | --- |
| 覆盖范围 | 只能盖住自己包住的入口 | ChatClient、模型、向量库、工具全覆盖 |
| 拿 token | 要自己解析各家响应结构 | 框架已提取成标准指标 |
| 维护成本 | 模型 SDK 一升级就可能失效 | 跟着框架版本走 |
| 容易漏的地方 | 流式、工具调用、内部重试 | 框架内部统一打点 |

## 二、底层原理到底怎么回事

一次 `call()` 在 Spring AI 内部依次产生四层 observation：ChatClient 层、Advisor 层、ChatModel 层、HTTP 层。看懂这个分层，指标名就不再是天书。

### 一次调用的完整链路

用户请求进来后，发生的事情按顺序是：

1. `ChatClient.prompt()...call()` 开始，产生 `spring.ai.chat.client` 的 observation，记录这次调用的整体耗时，标签里带「是否流式」。
2. 进入 advisor 链，每个 advisor 前后各记一次 `spring.ai.advisor`。你能直接看出是哪个 advisor 拖慢了请求。
3. 真正调用模型时产生 `gen_ai.client.operation`，这一段才是「模型生成本身花了多久」。
4. OpenAI、Anthropic 这类客户端还会额外产生 HTTP 层 observation，带方法、状态码，并把链路信息透传给下游网关。

每层都有独立的键值对。你在 Prometheus 里看到的指标，就是这些 observation 被 Micrometer 转成的计时器和计数器。

### 低基数和高基数的分界线

这是整套设计里最容易误解的一点：**指标只收低基数标签，链路追踪才收高基数标签。**

基数（cardinality）指一个标签有多少种取值。`gen_ai.request.model` 一般几种到十几种，属于低基数。`conversation.id` 每个会话一个值，几万起步，属于高基数。

为什么这么分？指标后端按「标签组合」存时间序列。会话 id 进了指标，等于每次对话新建一条曲线，存储和处理成本直接失控，查询也会卡死。

官方文档的表述很明确：低基数键会加到指标和链路上，高基数键只加到链路上。

落到实际需求上：

| 你想知道的事 | 数据在哪 |
| --- | --- |
| 哪个模型最贵、最慢 | 指标，因为模型名是低基数 |
| 某次具体对话的完整 prompt | 链路 trace，还要显式开启日志 |
| 用了哪些工具 | 指标里只有工具名，参数在 trace |
| 会话 id、用户 id | 只在 trace |

所以「想在指标里按用户维度看」这类需求，先算用户规模。几百个内部账号还能接受，面向 C 端就别碰。

### token 数据从哪来，到哪去

模型返回的响应里有 usage 字段，这是计费的原始依据。Spring AI 把它提取出来交给 Micrometer，记成一个计数器 `gen_ai.client.token.usage`。

到了 Prometheus 侧，序列长这样：

```
gen_ai_client_token_usage_total{gen_ai_token_type="input",  gen_ai_request_model="gpt-4o-mini"} 12034
gen_ai_client_token_usage_total{gen_ai_token_type="output", gen_ai_request_model="gpt-4o-mini"} 3021
gen_ai_client_token_usage_total{gen_ai_token_type="total",  gen_ai_request_model="gpt-4o-mini"} 15055
```

三行数据，两条是分项，一条是合计。算钱只用 input 和 output，把 total 也加进去就是重复计费。这是新手最常见的坑。

成本公式本身很朴素：

```
成本 = 输入 token ÷ 1,000,000 × 输入单价 + 输出 token ÷ 1,000,000 × 输出单价
```

单价按你合同上的数字填。多数厂商的输出价是输入价的数倍，缓存命中的输入部分还能再便宜一档。文档里另有缓存读取、缓存写入这类键，用来区分「真发给模型的」和「从缓存拿的」，但它们属于高基数，只在链路里出现，算钱时按你的账单口径处理。

### Spring AI 产出的全套指标

| 指标（Prometheus 侧名字） | 含义 |
| --- | --- |
| `gen_ai_client_operation_seconds_count/sum/max` | 模型调用的次数、总耗时、单次最大耗时 |
| `gen_ai_client_operation_active_count` | 当前在飞（还没返回）的模型调用数 |
| `gen_ai_client_token_usage_total` | token 消耗，按 `gen_ai_token_type` 分 input/output/total |
| `gen_ai_chat_client_operation_seconds_*` | 整条 ChatClient 调用（含 advisor 链）的耗时 |
| `db_vector_client_operation_seconds_*` | 向量库 query/add/upsert/delete 的耗时，带 `db_operation_name` 标签 |

`active_count` 是瞬时值，反映并发压力；`_seconds_sum` 除以 `_seconds_count` 才是平均耗时。两个别混。

RAG 慢的时候，先看 `db_vector_client_operation_seconds_*` 里 `db_operation_name="query"` 那段，再对比模型调用耗时，瓶颈在哪一目了然。

### 流式和异步场景的坑

OpenAI 的流式调用，HTTP 层那段 observation 不会挂在模型调用的 span 下面。原因是 SDK 内部切到了 `ForkJoinPool.commonPool()`，观察上下文在那一跳丢了。官方文档专门标注了这个限制。

实际影响：排障时发现流式请求的链路断成两截，别急着怀疑中间件。

## 三、实战：手把手写代码

四个文件跑通全链路：依赖配置、启动类、业务接口、记账 advisor。后面的 PromQL 和告警规则直接粘进 Prometheus 就能用。

### 第一步：依赖和配置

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
    <artifactId>ai-observability-demo</artifactId>
    <version>0.0.1-SNAPSHOT</version>
    <name>ai-observability-demo</name>

    <properties>
        <java.version>21</java.version>
        <spring-ai.version>2.1.0</spring-ai.version>
        <micrometer.version>1.18.0</micrometer.version>
    </properties>

    <dependencyManagement>
        <dependencies>
            <dependency>
                <groupId>org.springframework.ai</groupId>
                <artifactId>spring-ai-bom</artifactId>
                <version>${spring-ai.version}</version>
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
            <groupId>org.springframework.ai</groupId>
            <artifactId>spring-ai-starter-model-openai</artifactId>
            <version>2.1.0</version>
        </dependency>
        <dependency>
            <groupId>io.micrometer</groupId>
            <artifactId>micrometer-registry-prometheus</artifactId>
            <version>${micrometer.version}</version>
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

`micrometer-registry-prometheus` 是必须的。没有它，`/actuator/prometheus` 这个端点根本不会出现，指标只在内存里转一圈就没了。

配置里三件事：模型密钥、暴露端点、给所有指标统一打应用名标签。

```yaml
# src/main/resources/application.yml
server:
  port: 8080

spring:
  application:
    name: ai-observability-demo
  ai:
    openai:
      api-key: ${OPENAI_API_KEY}
      # 用兼容 OpenAI 协议的网关时改这里，默认是官方地址
      base-url: ${OPENAI_BASE_URL:https://api.openai.com}
      chat:
        options:
          temperature: 0.2

management:
  endpoints:
    web:
      exposure:
        include: health,metrics,prometheus
  metrics:
    tags:
      application: ${spring.application.name}

logging:
  level:
    org.springframework.ai: INFO
```

`include` 只放需要的三个，别写 `*`。`management.metrics.tags.application` 会让每条指标都带上应用名，多个服务共用一个 Prometheus 时靠它区分。

启动类没什么花样：

```java
package com.example.aiobs;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class AiObservabilityApplication {

    public static void main(String[] args) {
        SpringApplication.run(AiObservabilityApplication.class, args);
    }
}
```

### 第二步：一个能验证的接口

```java
package com.example.aiobs.web;

import com.example.aiobs.metrics.SceneMetricsAdvisor;
import org.springframework.ai.chat.client.ChatClient;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/api/chat")
public class ChatController {

    private final ChatClient chatClient;

    public ChatController(ChatClient.Builder chatClientBuilder,
                          SceneMetricsAdvisor sceneMetricsAdvisor) {
        this.chatClient = chatClientBuilder
                .defaultAdvisors(sceneMetricsAdvisor)
                .build();
    }

    @GetMapping("/summary")
    public String summary(@RequestParam("text") String text) {
        return chatClient.prompt()
                .user(u -> u.text("把这段用户反馈压缩成一句结论，不超过 30 字：{text}")
                        .param("text", text))
                .advisors(a -> a.param(SceneMetricsAdvisor.SCENE_PARAM, "feedback_summary"))
                .call()
                .content();
    }
}
```

`.advisors(a -> a.param(...))` 的作用是把业务场景塞进这次调用的上下文，advisor 里能读出来。别用 Query 参数直接当标签——用户能随便传值，标签基数就由用户决定了。

跑起来验证：

```bash
export OPENAI_API_KEY=sk-你的密钥
mvn spring-boot:run

curl "http://localhost:8080/api/chat/summary?text=登录一直转圈"
curl -s http://localhost:8080/actuator/prometheus | grep gen_ai_client
```

第二条命令如果能看到 `gen_ai_client_token_usage_total{gen_ai_token_type="input",...}` 这三行，说明 observation → Micrometer → Prometheus 这条链路已经通了。

### 第三步：按业务场景记账

框架给的指标只有模型维度，没有业务维度。要回答「客服问答贵还是商品摘要贵」，得自己加一层。

```java
package com.example.aiobs.metrics;

import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.instrument.Timer;
import java.util.concurrent.TimeUnit;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.ai.chat.client.ChatClientRequest;
import org.springframework.ai.chat.client.ChatClientResponse;
import org.springframework.ai.chat.client.advisor.api.CallAdvisor;
import org.springframework.ai.chat.client.advisor.api.CallAdvisorChain;
import org.springframework.core.Ordered;

public class SceneMetricsAdvisor implements CallAdvisor {

    public static final String SCENE_PARAM = "ai.scene";

    private static final Logger log = LoggerFactory.getLogger(SceneMetricsAdvisor.class);

    private final MeterRegistry meterRegistry;
    private final long slowThresholdMillis;

    public SceneMetricsAdvisor(MeterRegistry meterRegistry, long slowThresholdMillis) {
        this.meterRegistry = meterRegistry;
        this.slowThresholdMillis = slowThresholdMillis;
    }

    @Override
    public String getName() {
        return "sceneMetricsAdvisor";
    }

    @Override
    public int getOrder() {
        // 数值越小越靠外层，放最外层才能把整条 advisor 链的耗时都算进去
        return Ordered.HIGHEST_PRECEDENCE + 100;
    }

    @Override
    public ChatClientResponse adviseCall(ChatClientRequest request, CallAdvisorChain chain) {
        String scene = resolveScene(request);
        long startNanos = System.nanoTime();
        String outcome = "success";
        try {
            ChatClientResponse response = chain.nextCall(request);
            return response;
        } catch (RuntimeException ex) {
            outcome = "error";
            throw ex;
        } finally {
            long elapsedNanos = System.nanoTime() - startNanos;

            meterRegistry.counter("ai.scene.calls",
                    "scene", scene,
                    "outcome", outcome).increment();

            Timer.builder("ai.scene.latency")
                    .description("按业务场景统计的模型调用耗时")
                    .tag("scene", scene)
                    .tag("outcome", outcome)
                    .register(meterRegistry)
                    .record(elapsedNanos, TimeUnit.NANOSECONDS);

            long elapsedMillis = TimeUnit.NANOSECONDS.toMillis(elapsedNanos);
            if (elapsedMillis > slowThresholdMillis) {
                log.warn("慢调用 scene={} outcome={} elapsed={}ms", scene, outcome, elapsedMillis);
            }
        }
    }

    private String resolveScene(ChatClientRequest request) {
        Object scene = request.context().get(SCENE_PARAM);
        // 没传场景就记 default，别让缺参数把正常请求打挂
        return scene == null ? "default" : scene.toString();
    }
}
```

几处关键设计：

- `finally` 里记账，成功失败都会留下计时，异常路径不会漏统计。
- 计数器用 `outcome` 标签区分成败，比单独建两个指标更好写告警表达式。
- 慢调用日志只记场景和耗时，绝不记 prompt。日志一旦带上用户原文，后面全是麻烦。
- MeterRegistry 对同名同标签的 meter 会复用，每次调用都 `builder()` 不会新建对象。

把它注册成 bean：

```java
package com.example.aiobs.config;

import com.example.aiobs.metrics.SceneMetricsAdvisor;
import io.micrometer.core.instrument.MeterRegistry;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration
public class AiClientConfig {

    @Bean
    public SceneMetricsAdvisor sceneMetricsAdvisor(MeterRegistry meterRegistry) {
        return new SceneMetricsAdvisor(meterRegistry, 5000L);
    }
}
```

### 第四步：PromQL 和告警规则

指标有了，接下来是把它变成能看的东西。下面几条查询粘到 Grafana 里直接出图：

```promql
# 每小时输入 token，按模型分组
sum by (gen_ai_request_model) (
  rate(gen_ai_client_token_usage_total{gen_ai_token_type="input"}[5m])
) * 3600
```

```promql
# 每小时花费（美元）。0.15 和 0.60 是示例单价，换成你自己账单上的数字
sum by (gen_ai_request_model) (
  rate(gen_ai_client_token_usage_total{gen_ai_token_type="input"}[5m])
) * 3600 / 1000000 * 0.15
+
sum by (gen_ai_request_model) (
  rate(gen_ai_client_token_usage_total{gen_ai_token_type="output"}[5m])
) * 3600 / 1000000 * 0.60
```

```promql
# 平均耗时（秒）与场景错误率
sum by (gen_ai_request_model) (rate(gen_ai_client_operation_seconds_sum[5m]))
/
sum by (gen_ai_request_model) (rate(gen_ai_client_operation_seconds_count[5m]))

sum by (scene) (rate(ai_scene_calls_total{outcome="error"}[5m]))
/
sum by (scene) (rate(ai_scene_calls_total[5m]))
```

告警规则清单，存成 `ai-alerts.yml` 交给 Prometheus 加载：

```yaml
groups:
  - name: ai-platform
    rules:
      - alert: AiTokenSpendTooFast
        expr: sum(rate(gen_ai_client_token_usage_total{gen_ai_token_type="total"}[1h])) * 3600 > 2000000
        for: 10m
        labels:
          severity: warning
        annotations:
          summary: "模型 token 消耗超过每小时 200 万"

      - alert: AiSceneErrorRateHigh
        expr: |
          sum by (scene) (rate(ai_scene_calls_total{outcome="error"}[5m]))
          /
          sum by (scene) (rate(ai_scene_calls_total[5m])) > 0.05
        for: 5m
        labels:
          severity: critical
        annotations:
          summary: "场景 {{ $labels.scene }} 模型调用错误率超过 5%"

      - alert: AiCallSlow
        expr: |
          sum by (gen_ai_request_model) (rate(gen_ai_client_operation_seconds_sum[5m]))
          /
          sum by (gen_ai_request_model) (rate(gen_ai_client_operation_seconds_count[5m])) > 8
        for: 10m
        labels:
          severity: warning
        annotations:
          summary: "模型 {{ $labels.gen_ai_request_model }} 平均耗时超过 8 秒"
```

token 那条用 total 就够，别把三条加起来。阈值 200 万这种数字要按自己业务量定，拍脑袋抄过去只会天天误报。

## 四、踩坑经验和最佳实践

这些坑基本都踩过一遍，按杀伤力从大到小排。

**标签基数是最贵的错误。** 一万用户乘五个模型，就是五万条时间序列，Prometheus 内存直接翻倍。规则记牢：标签取值必须是有限、可控、跟用户无关的枚举。场景名可以，用户 id、会话 id、订单号一律不行。

**total 被重复计费。** 有人写 `sum(rate(gen_ai_client_token_usage_total[5m]))` 就以为拿到了全部消耗，其实 input、output、total 三条全加了一遍，数字直接翻三倍。算钱只取 input 和 output。

**重试让账单和业务量对不上。** 网关重试、SDK 重试，一次业务请求可能打了三次模型。这时 `gen_ai_client_operation_seconds_count` 涨得比业务 QPS 快，属于正常现象。想统计用户感知的延迟，看自己 advisor 那个 timer；想看模型侧的真实调用，看框架指标。

**流式场景 token 可能是 0。** 流式响应的 usage 依赖服务端返回，部分兼容 OpenAI 协议的网关压根不返回 usage，指标会一直是 0。上线前拿一条真实流式请求验证，别等月底记账才发现。

**`log-prompt` 不是白开的。** 默认关闭。打开它会把用户原文写进日志，一次排障就可能把对话内容落进 ELK。要用就临时开、按包级别限流、排完立刻关。

**Actuator 端点别裸奔。** `/actuator/prometheus` 暴露的是全量指标，包括内部指标名和业务规模。只在集群内网开放，或者加一层鉴权和网关白名单。

**指标名搜不到？** Micrometer 里的 `gen_ai.client.token.usage` 到了 Prometheus 变成 `gen_ai_client_token_usage_total`：点换下划线，计数器补 `_total`。按 Java 代码里的点号去 Grafana 搜，一条都搜不出来。

**observation 不生效的常见原因。** 自己 `new` 出来的 ChatClient、手工构造的模型客户端，绕过了自动配置，自然没有 observation。走注入的 `ChatClient.Builder`，或者自己把 ObservationRegistry 传进去。

## 五、性能对比和技术选型

三种方案，对应三种预算和三种问题。

| 方案 | 接入成本 | 能回答什么 | 主要代价 |
| --- | --- | --- | --- |
| 纯日志埋点 | 半天 | 事后 grep 单次请求 | 无法聚合；隐私风险高；日志存储费 |
| Micrometer 指标（本文） | 半天到一天 | 花了多少钱、多慢、错多少 | 看不到单次调用内容；要控基数 |
| 全链路 tracing | 两到三天 | 单次调用每一步的全貌 | collector、采样、存储都要钱 |

我的建议是先上指标，再补 tracing。理由很实在：指标数据量取决于标签组合数，请求涨十倍几乎不涨；trace 数据量跟请求数成正比，全量采集的存储账单比模型账单还吓人。trace 从 10% 采样起步就够用。

开销方面，计时和计数是内存里的原子操作，单次几十微秒量级，跟一次几百毫秒的模型调用比可以忽略。真正贵的永远是标签基数，不是采集动作本身。

什么时候必须上 tracing？两种情况：一次请求跨多个模型调用要串起来看，或者要把模型调用和业务调用拼成一条链路定位。除此之外，指标加慢日志已经能解决八成问题。

## 六、总结

Spring AI 的监控不是从零搭，而是把已经存在的 observation 接出去。Micrometer 加 actuator 两个依赖，`/actuator/prometheus` 就有数据，成本不到一天。

token 账按 input 和 output 分开算，`total` 那条是给你对账用的，加进去就重复了。

业务维度靠自定义 advisor 补，标签必须是可控枚举。场景可以，用户不行。

先指标后 tracing。等指标告诉你「哪个场景、哪个模型、哪段时间」出问题了，再决定要不要为单次请求的全貌付那笔存储费。

文 / 会编程的吕洞宾

## 参考资料

- [Spring AI Observability](https://docs.spring.io/spring-ai/reference/observability/index.html)
- [Spring AI Advisors API](https://docs.spring.io/spring-ai/reference/api/advisors.html)
- [Spring Boot Metrics](https://docs.spring.io/spring-boot/reference/actuator/metrics.html)
- [Micrometer — Naming Meters](https://docs.micrometer.io/micrometer/reference/concepts/naming.html)
- [OpenTelemetry — Semantic Conventions for Generative AI](https://opentelemetry.io/docs/specs/semconv/gen-ai/)
