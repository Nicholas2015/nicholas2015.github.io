---
title: 换Embedding模型，Java向量库无损迁移
date: 2026-12-08 17:35:44
tags: ["AI", "RAG", "Spring AI", "Redis"]
categories: ai
---

# 换Embedding模型，Java向量库无损迁移

> 换个 Embedding 模型，本来只是想省点钱，结果 RAG 服务开始胡说八道。更气人的是它不报错——召回看着正常，答案全错位。嵌入模型一换，旧向量就等于全部作废，向量库必须重建。这篇文章把原因讲透，再给一套能上生产的做法：新索引并行建、ID 保持稳定、读路径灰度切、旧索引最后删。

## 一、这个问题到底是什么

先记住一句话：**换 Embedding 模型不是改一行配置，是换一整套坐标系。**

Embedding 就是把一段文字压成一串小数，比如 1024 个浮点数。语义越接近的文字，这串数字在空间里的距离越近。向量库（这里用 Redis 的向量检索）存的就是这串数字，加上原文和一点元数据。它不知道这串数字是谁算出来的，也不关心。

所以换模型会踩三种坑，一种比一种阴：

**第一种，维度变了。** 老模型 `text-embedding-ada-002` 出 1536 维，新模型 `text-embedding-3-small` 默认也是 1536 维，但你为了省内存把它设成 1024 维。Redis 的向量索引在创建那一刻就把维度写死了，写入 1024 维的向量，它直接拒绝，报错大意是「向量 blob 长度和字段长度对不上」。这类错误还算友好，至少它报错。

**第二种，维度没变。** 1536 换成 1536，写入成功，查询成功，日志干净。可两套向量根本不在一个空间里，距离算出来毫无意义。用户问「退款多久到账」，旧库能召回的退款说明，新模型查出来排第一的可能是「退款政策总则」。这种故障不报错，只掉准确率，最容易被当成「模型变笨了」糊弄过去。

**第三种，查询和入库用了不同模型。** 库里是旧向量，查询时用新模型算 query 向量。同样是静默错误，召回率直接塌方。

三种坑的共同点是：**向量不可迁移，只能重算。** 文本还在，向量得用新模型重新过一遍。所以真正的问题不是「怎么改配置」，而是「怎么在不长时间停服的前提下，把几百万条向量换一遍，还留好回滚的路」。

数据量决定策略。几万条、能接受半小时停服，直接清库重建，最省事。上百万条、RAG 是核心功能，就得走双索引：老索引继续服务，新索引在后台慢慢建，建完灰度切读，观察几天再删旧的。下面的代码按双索引方案写。

## 二、底层原理到底怎么回事

### 向量索引是一张「列宽固定」的表

Redis 做向量检索靠 RediSearch 模块。建索引时你要声明一个向量字段，里面必须带 `DIM`（维度）和距离算法。这个声明一旦执行，索引的「列宽」就固定了。

Spring AI 的 `initializeSchema(true)` 只做一件事：**索引不存在就创建，存在就跳过**。它不会帮你改维度，也不会提示你维度变了。这是很多人踩坑的根源——以为改完配置重启就自动迁移，实际上索引还是老的那张，只是写入开始报错。

换模型必须换索引名。`kb_docs_v1` 留着，新建 `kb_docs_v2`。名字不同，就是两张互不干扰的表。

### 为什么不同模型的向量不能混

两个模型训练的目标不一样，压缩出来的空间也不一样。可以这么理解：同一个城市，一张地图用米作单位，另一张用「步行分钟」作单位。你把两张图的坐标混在一张表里算距离，得到的数字没有任何物理意义。

更麻烦的是相似度分数不可比。余弦相似度落在 -1 到 1 之间，但不同模型的分布差别很大。老模型上 0.75 算「比较相关」，新模型可能整体偏高，0.75 只是「勉强沾边」；也可能整体偏低，0.75 已经是强相关。所以阈值必须重新标定，不能照抄。

### 重建一次要花多少内存和钱

一个 float32 占 4 字节。1024 维一条向量就是 4KB，1536 维是 6KB。

- 100 万个分片，1024 维：约 4GB 纯向量数据
- 100 万个分片，1536 维：约 6GB
- 双索引并存期间，两份都占着：内存直接翻倍

HNSW 索引本身还有图结构的额外开销，实际占用会比裸算高，按 1.3 到 1.5 倍估比较稳。

费用这边，Embedding 按 token 计费。全量重算等于把整个知识库的 token 再付一次钱。这也是为什么大批量场景要用更便宜的模型，以及为什么迁移要安排在低峰期跑。

### 双索引迁移的四个阶段

1. **建**：用新模型把原文重新切分、重新算向量，写进 `v2`，ID 用业务主键派生，保证重跑不会重复。
2. **补**：迁移期间业务还在改文章，靠 `updated_at` 做增量补齐，把落在窗口里的改动同步过去。
3. **切**：读路径根据配置决定查 `v1` 还是 `v2`，先切 5% 流量对比答案，再全量。
4. **删**：观察几天确认没问题，删掉 `v1` 的索引和数据，把内存还回来。

回滚很简单：把读路径配置改回 `v1` 就行，旧索引在那几天别动。

## 三、实战：手把手写代码

下面这套代码基于 Spring Boot + Spring AI，跑在 Java 21 上，向量库用 Redis（需要带 RediSearch 的 Redis Stack）。

### 依赖和配置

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
    <artifactId>rag-reindex</artifactId>
    <version>1.0.0</version>

    <properties>
        <java.version>21</java.version>
    </properties>

    <dependencyManagement>
        <dependencies>
            <dependency>
                <groupId>org.springframework.ai</groupId>
                <artifactId>spring-ai-bom</artifactId>
                <version>2.1.0</version>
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
            <artifactId>spring-boot-starter-jdbc</artifactId>
            <version>4.2.0</version>
        </dependency>
        <dependency>
            <groupId>com.mysql</groupId>
            <artifactId>mysql-connector-j</artifactId>
            <version>26.10.0</version>
        </dependency>
        <dependency>
            <groupId>org.springframework.ai</groupId>
            <artifactId>spring-ai-starter-model-openai</artifactId>
            <version>2.1.0</version>
        </dependency>
        <dependency>
            <groupId>org.springframework.ai</groupId>
            <artifactId>spring-ai-starter-vector-store-redis</artifactId>
            <version>2.1.0</version>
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

配置里最关键的两处：Embedding 模型和维度写在一起，索引名单独可配。

```yaml
server:
  port: 8080

spring:
  datasource:
    url: jdbc:mysql://localhost:3306/kb?useSSL=false&serverTimezone=Asia/Shanghai
    username: kb
    password: ${MYSQL_PASSWORD}
  ai:
    openai:
      api-key: ${OPENAI_API_KEY}
      embedding:
        options:
          model: text-embedding-3-small
          dimensions: 1024
      chat:
        options:
          model: gpt-4.1-mini

rag:
  redis-uri: redis://localhost:6379
  index:
    active: kb_docs_v1
    next: kb_docs_v2
    prefix: "rag:"
    top-k: 5
    similarity-threshold: 0.55
  migration:
    page-size: 200
    chunk-size: 500
    chunk-overlap: 80
    embedding-tag: text-embedding-3-small-1024
    run-on-startup: false
    compare-enabled: false
```

业务表就两张，一张存知识库原文，一张存验收用的问题清单。

```sql
CREATE TABLE kb_article (
    id         BIGINT PRIMARY KEY AUTO_INCREMENT,
    title      VARCHAR(255) NOT NULL,
    content    MEDIUMTEXT   NOT NULL,
    updated_at DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

CREATE TABLE kb_eval_question (
    id       BIGINT PRIMARY KEY AUTO_INCREMENT,
    question VARCHAR(500) NOT NULL
);
```

### 示例一：索引工厂和配置类

为什么不用 starter 的自动配置？因为自动配置只会给你一个 `VectorStore`，而迁移期间要同时操作两个索引。自己建工厂，按索引名拿实例，顺便把前缀隔离开——删旧索引时不会误伤新数据。

```java
package com.example.rag.config;

import org.springframework.boot.context.properties.ConfigurationProperties;

@ConfigurationProperties(prefix = "rag")
public record RagProperties(String redisUri, Index index, Migration migration) {

    public record Index(String active, String next, String prefix, int topK, double similarityThreshold) {
    }

    public record Migration(int pageSize, int chunkSize, int chunkOverlap, String embeddingTag,
                            boolean runOnStartup, boolean compareEnabled) {
    }
}
```

这个 record 用构造器绑定，YAML 里的 `embedding-tag`、`run-on-startup` 会自动映射到驼峰字段，不用写 getter 和 setter。

```java
package com.example.rag.config;

import org.springframework.ai.embedding.EmbeddingModel;
import org.springframework.ai.vectorstore.VectorStore;
import org.springframework.ai.vectorstore.redis.RedisVectorStore;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import redis.clients.jedis.RedisClient;

@Configuration
public class VectorStoreConfig {

    @Bean
    public RedisClient redisClient(RagProperties properties) {
        return RedisClient.create(properties.redisUri());
    }

    @Bean
    public VectorStoreFactory vectorStoreFactory(RedisClient redisClient,
                                                 EmbeddingModel embeddingModel,
                                                 RagProperties properties) {
        return new VectorStoreFactory(redisClient, embeddingModel, properties);
    }
}
```

`RedisClient` 是线程安全的连接对象，整个应用共享一个就够，别每次查询都新建。下面这个工厂按索引名缓存实例：

```java
package com.example.rag.config;

import org.springframework.ai.embedding.EmbeddingModel;
import org.springframework.ai.vectorstore.VectorStore;
import org.springframework.ai.vectorstore.redis.RedisVectorStore;
import redis.clients.jedis.RedisClient;

import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

public class VectorStoreFactory {

    private final RedisClient redisClient;
    private final EmbeddingModel embeddingModel;
    private final RagProperties properties;
    private final Map<String, VectorStore> cache = new ConcurrentHashMap<>();

    public VectorStoreFactory(RedisClient redisClient, EmbeddingModel embeddingModel, RagProperties properties) {
        this.redisClient = redisClient;
        this.embeddingModel = embeddingModel;
        this.properties = properties;
    }

    public VectorStore get(String indexName) {
        return cache.computeIfAbsent(indexName, name -> RedisVectorStore.builder(redisClient, embeddingModel)
                .indexName(name)
                .prefix(properties.index().prefix() + name + ":")
                .initializeSchema(true)
                .build());
    }
}
```

`prefix` 一定要带索引名。Redis 里所有向量数据都是普通 key，靠前缀区分归属。如果两个索引共用一个前缀，后面执行「删索引并删数据」时就会把新库一起带走。

主类需要开启配置属性扫描，同时排除自动配置的 Redis 向量库，避免出现两个 `VectorStore` 抢注入。

```java
package com.example.rag;

import org.springframework.ai.vectorstore.redis.autoconfigure.RedisVectorStoreAutoConfiguration;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.boot.context.properties.ConfigurationPropertiesScan;

@SpringBootApplication(exclude = RedisVectorStoreAutoConfiguration.class)
@ConfigurationPropertiesScan
public class RagReindexApplication {

    public static void main(String[] args) {
        SpringApplication.run(RagReindexApplication.class, args);
    }
}
```

### 示例二：全量重建与增量补齐

切分逻辑自己写，别用固定字符数硬切。下面这版按字符窗口切，带重叠，保证一句话不会被拦腰斩断；重叠区让跨段落的语义在两边都能被检索到。

```java
package com.example.rag.migration;

import java.util.ArrayList;
import java.util.List;

public final class TextChunker {

    private TextChunker() {
    }

    public static List<String> split(String text, int size, int overlap) {
        List<String> result = new ArrayList<>();
        if (text == null || text.isBlank()) {
            return result;
        }
        int step = Math.max(1, size - overlap);
        for (int start = 0; start < text.length(); start += step) {
            int end = Math.min(text.length(), start + size);
            result.add(text.substring(start, end));
            if (end == text.length()) {
                break;
            }
        }
        return result;
    }
}
```

重建任务的关键在 ID 的生成方式：`kb-{文章ID}-{分片序号}`。同样的文章重跑一次，算出来的 ID 一模一样，写入按 ID 覆盖，不会产生重复分片。这一点比什么重试逻辑都重要。

```java
package com.example.rag.migration;

import com.example.rag.config.RagProperties;
import com.example.rag.config.VectorStoreFactory;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.ai.document.Document;
import org.springframework.ai.vectorstore.VectorStore;
import org.springframework.boot.ApplicationArguments;
import org.springframework.boot.ApplicationRunner;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

@Component
public class EmbeddingMigrationJob implements ApplicationRunner {

    private static final Logger log = LoggerFactory.getLogger(EmbeddingMigrationJob.class);

    private final JdbcTemplate jdbcTemplate;
    private final VectorStoreFactory vectorStoreFactory;
    private final RagProperties properties;

    public EmbeddingMigrationJob(JdbcTemplate jdbcTemplate,
                                 VectorStoreFactory vectorStoreFactory,
                                 RagProperties properties) {
        this.jdbcTemplate = jdbcTemplate;
        this.vectorStoreFactory = vectorStoreFactory;
        this.properties = properties;
    }

    @Override
    public void run(ApplicationArguments args) {
        if (!properties.migration().runOnStartup()) {
            log.info("跳过全量重建：rag.migration.run-on-startup=false");
            return;
        }
        MigrationResult result = rebuildAll();
        log.info("重建完成：索引={}，分片={}，耗时={}ms",
                result.indexName(), result.chunks(), result.costMillis());
    }

    public MigrationResult rebuildAll() {
        long startedAt = System.currentTimeMillis();
        String targetIndex = properties.index().next();
        VectorStore target = vectorStoreFactory.get(targetIndex);
        int pageSize = properties.migration().pageSize();
        long lastId = 0L;
        int chunks = 0;

        while (true) {
            List<ArticleRow> rows = jdbcTemplate.query("""
                            SELECT id, title, content, updated_at FROM kb_article
                            WHERE id > ? ORDER BY id LIMIT ?
                            """,
                    (rs, rowNum) -> new ArticleRow(rs.getLong("id"), rs.getString("title"),
                            rs.getString("content"), rs.getTimestamp("updated_at").toInstant()),
                    lastId, pageSize);
            if (rows.isEmpty()) {
                break;
            }

            List<Document> batch = new ArrayList<>();
            for (ArticleRow row : rows) {
                List<String> pieces = TextChunker.split(row.content(),
                        properties.migration().chunkSize(),
                        properties.migration().chunkOverlap());
                for (int i = 0; i < pieces.size(); i++) {
                    batch.add(Document.builder()
                            .id("kb-" + row.id() + "-" + i)
                            .text(pieces.get(i))
                            .metadata(Map.of(
                                    "articleId", row.id(),
                                    "chunkIndex", i,
                                    "title", row.title(),
                                    "updatedAt", row.updatedAt().toString(),
                                    "embeddingModel", properties.migration().embeddingTag()))
                            .build());
                }
                lastId = row.id();
            }

            writeWithRetry(target, batch);
            chunks += batch.size();
            log.info("已处理到 articleId={}，累计分片={}", lastId, chunks);
        }

        return new MigrationResult(targetIndex, chunks, System.currentTimeMillis() - startedAt);
    }

    public int syncIncremental(Instant since) {
        VectorStore target = vectorStoreFactory.get(properties.index().next());
        List<ArticleRow> rows = jdbcTemplate.query("""
                        SELECT id, title, content, updated_at FROM kb_article
                        WHERE updated_at >= ? ORDER BY id
                        """,
                (rs, rowNum) -> new ArticleRow(rs.getLong("id"), rs.getString("title"),
                        rs.getString("content"), rs.getTimestamp("updated_at").toInstant()),
                java.sql.Timestamp.from(since));

        List<Document> batch = new ArrayList<>();
        for (ArticleRow row : rows) {
            List<String> pieces = TextChunker.split(row.content(),
                    properties.migration().chunkSize(),
                    properties.migration().chunkOverlap());
            for (int i = 0; i < pieces.size(); i++) {
                batch.add(Document.builder()
                        .id("kb-" + row.id() + "-" + i)
                        .text(pieces.get(i))
                        .metadata(Map.of(
                                "articleId", row.id(),
                                "chunkIndex", i,
                                "title", row.title(),
                                "updatedAt", row.updatedAt().toString(),
                                "embeddingModel", properties.migration().embeddingTag()))
                        .build());
            }
        }
        if (!batch.isEmpty()) {
            writeWithRetry(target, batch);
        }
        log.info("增量补齐：文章={}，分片={}", rows.size(), batch.size());
        return batch.size();
    }

    private void writeWithRetry(VectorStore store, List<Document> batch) {
        if (batch.isEmpty()) {
            return;
        }
        for (int attempt = 1; attempt <= 3; attempt++) {
            try {
                store.add(batch);
                return;
            } catch (RuntimeException ex) {
                if (attempt == 3) {
                    throw ex;
                }
                log.warn("第 {} 次写入失败，准备重试：{}", attempt, ex.getMessage());
                try {
                    Thread.sleep(1000L * attempt);
                } catch (InterruptedException ie) {
                    Thread.currentThread().interrupt();
                    throw new IllegalStateException("重建被中断", ie);
                }
            }
        }
    }

    public record MigrationResult(String indexName, int chunks, long costMillis) {
    }

    public record ArticleRow(long id, String title, String content, Instant updatedAt) {
    }
}
```

`add` 一次塞一批，Spring AI 内部会按 token 预算自动拆成多次 Embedding 请求。批次别调太大，200 篇一次比较稳，太大容易撞上接口的速率限制，重试一次反而更慢。

增量补齐的触发点有两个：迁移期间用定时任务每 10 分钟跑一次，切流之后再用它兜一遍底。时间窗口往前多留 5 分钟，避免事务提交延迟导致漏数据。

### 示例三：读路径灰度和效果对比

读路径只认配置里的 `active` 索引。切流不是改代码，是改配置重启或者接配置中心热更新。

```java
package com.example.rag.query;

import com.example.rag.config.RagProperties;
import com.example.rag.config.VectorStoreFactory;
import org.springframework.ai.chat.client.ChatClient;
import org.springframework.ai.document.Document;
import org.springframework.ai.vectorstore.SearchRequest;
import org.springframework.ai.vectorstore.VectorStore;
import org.springframework.stereotype.Service;

import java.util.List;
import java.util.stream.Collectors;

@Service
public class RagQueryService {

    private final VectorStoreFactory vectorStoreFactory;
    private final RagProperties properties;
    private final ChatClient chatClient;

    public RagQueryService(VectorStoreFactory vectorStoreFactory,
                           RagProperties properties,
                           ChatClient.Builder chatClientBuilder) {
        this.vectorStoreFactory = vectorStoreFactory;
        this.properties = properties;
        this.chatClient = chatClientBuilder.build();
    }

    public RagAnswer ask(String question) {
        String indexName = properties.index().active();
        VectorStore store = vectorStoreFactory.get(indexName);

        List<Document> hits = store.similaritySearch(SearchRequest.builder()
                .query(question)
                .topK(properties.index().topK())
                .similarityThreshold(properties.index().similarityThreshold())
                .build());

        if (hits == null || hits.isEmpty()) {
            return new RagAnswer("资料里没有相关内容。", indexName, List.of());
        }

        String context = hits.stream()
                .map(Document::getText)
                .collect(Collectors.joining("\n\n---\n\n"));

        String answer = chatClient.prompt()
                .system("你只根据给定资料回答。资料里没有的，直接说不知道，不要自己编。")
                .user(u -> u.text("资料：\n{context}\n\n问题：{question}")
                        .param("context", context)
                        .param("question", question))
                .call()
                .content();

        List<String> sources = hits.stream()
                .map(d -> String.valueOf(d.getMetadata().get("title")))
                .distinct()
                .toList();

        return new RagAnswer(answer, indexName, sources);
    }

    public record RagAnswer(String answer, String indexName, List<String> sources) {
    }
}
```

切之前先量。拿评测问题分别打两个索引，看同一批问题召回的第一条是不是同一篇文档。重合度高、且新索引的分数更集中，才敢放量。

```java
package com.example.rag.migration;

import com.example.rag.config.RagProperties;
import com.example.rag.config.VectorStoreFactory;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.ai.document.Document;
import org.springframework.ai.vectorstore.SearchRequest;
import org.springframework.ai.vectorstore.VectorStore;
import org.springframework.boot.ApplicationArguments;
import org.springframework.boot.ApplicationRunner;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

import java.util.List;

@Component
public class IndexCompareRunner implements ApplicationRunner {

    private static final Logger log = LoggerFactory.getLogger(IndexCompareRunner.class);

    private final JdbcTemplate jdbcTemplate;
    private final VectorStoreFactory vectorStoreFactory;
    private final RagProperties properties;

    public IndexCompareRunner(JdbcTemplate jdbcTemplate,
                              VectorStoreFactory vectorStoreFactory,
                              RagProperties properties) {
        this.jdbcTemplate = jdbcTemplate;
        this.vectorStoreFactory = vectorStoreFactory;
        this.properties = properties;
    }

    @Override
    public void run(ApplicationArguments args) {
        if (!properties.migration().compareEnabled()) {
            return;
        }
        List<String> questions = jdbcTemplate.queryForList(
                "SELECT question FROM kb_eval_question ORDER BY id LIMIT 30", String.class);

        VectorStore oldStore = vectorStoreFactory.get(properties.index().active());
        VectorStore newStore = vectorStoreFactory.get(properties.index().next());

        int sameTop1 = 0;
        for (String question : questions) {
            Document oldTop = topOne(oldStore, question);
            Document newTop = topOne(newStore, question);
            if (oldTop != null && newTop != null && oldTop.getId().equals(newTop.getId())) {
                sameTop1++;
            }
            log.info("问题={} | 旧={} ({}) | 新={} ({})", question,
                    oldTop == null ? "无" : oldTop.getMetadata().get("articleId"),
                    oldTop == null ? "-" : String.format("%.3f", oldTop.getScore()),
                    newTop == null ? "无" : newTop.getMetadata().get("articleId"),
                    newTop == null ? "-" : String.format("%.3f", newTop.getScore()));
        }
        log.info("Top1 一致率：{}/{}", sameTop1, questions.size());
    }

    private Document topOne(VectorStore store, String question) {
        List<Document> hits = store.similaritySearch(SearchRequest.builder()
                .query(question)
                .topK(1)
                .similarityThreshold(0.0)
                .build());
        return hits == null || hits.isEmpty() ? null : hits.get(0);
    }
}
```

注意对比时把阈值设成 0，否则分数分布不同会导致某一边直接返回空，比不出东西。这个工具只在验收阶段打开，平时关掉，别让它常驻消耗 token。

## 四、踩坑经验和最佳实践

**索引名一定换。** 别在原索引上重建。`initializeSchema` 看到索引已存在就跳过，维度还是旧值，你说它错它也不报错，直到第一条写入失败。

**旧阈值不能直接搬。** 换模型后相似度分数分布会变。做法是拿 30 条带标准答案的问题，把新索引的第一条分数打印出来，取一个能滤掉明显无关项的值。宁可先松一点，看真实流量再收紧。

**迁移窗口里的新增和修改必须补。** 全量跑完那一刻不是结束，是开始。文章还在更新，靠 `updated_at` 做增量，定时跑，切流后再兜一遍。时间窗口多留几分钟。

**ID 别用随机 UUID。** 每次重跑都生成新 ID，库里就会出现「同一段文本两份向量」，topK 里全是重复内容，看着召回 5 条，实际只有 2 篇。用业务主键加序号，重跑幂等。

**内存要提前算。** 双索引期间向量数据翻倍，HNSW 还要额外占。Redis 一旦内存打满开始淘汰 key，你的向量库会以最莫名其妙的方式坏掉。提前扩容，或者只在低峰期跑重建。

**删索引要用带删数据的命令。** `FT.DROPINDEX kb_docs_v1 DD`，`DD` 不加的话索引没了数据还在，内存白占。前提是前缀隔离做好了，否则会误删。

**元数据过滤要单独建字段。** 想按文章 ID 或者分类过滤，索引里得把这些字段建成 tag 或 numeric，不然过滤条件直接报错。这一步在建索引时就要定好，事后补要重建。

**监控看两个数：** 检索命中率（返回非空的请求占比）和答案引用覆盖率。切流后这两个数掉超过 10%，别犹豫，先切回去。

## 五、性能对比和技术选型

| 方案 | 停服时间 | 额外成本 | 回滚难度 | 适用规模 |
| --- | --- | --- | --- | --- |
| 清库重建 | 全量重建耗时，几十分钟到几小时 | 无 | 难，旧数据已删 | 十万条以内，可接受停服 |
| 双索引灰度 | 零停服 | 内存翻倍 + 一次全量 Embedding 费用 | 容易，改配置即回滚 | 十万条以上，RAG 是核心功能 |
| 懒迁移 | 零停服 | 长期双份存储 | 容易 | 不推荐，查询逻辑会越来越脏 |

耗时估算按 Embedding 接口的吞吐算，不按 CPU 算。瓶颈几乎永远在远程调用上，不在本地切分。100 万字知识库、按 500 字一片、重叠 80 字，大约 2400 个分片，批量 200 条一批，正常十几分钟能跑完；撞上速率限制就按重试退避往后拖。

成本主要是重算 Embedding 的 token 费。这也是换模型的动机本身：便宜模型的全量重算费用，往往一两周就能从日常调用费里省回来。

选型建议很直接：能在凌晨停机两小时的，清库重建，代码少一半，出错面也小。不能停的，老老实实双索引。懒迁移那种「查到旧数据再补算」的写法，只在极端场景下用，维护成本会反噬。

## 六、总结

换 Embedding 模型这件事，核心认知只有一条：**向量是模型算出来的派生数据，模型一换，旧向量全部作废。**

落地就四步：

- 新建索引，别改旧的，名字带上版本
- 用业务主键派生分片 ID，保证重跑幂等
- 全量跑完再增量补，切流前用评测问题对比两边召回
- 灰度切读，观察命中率，稳定几天再删旧索引

最容易被忽略的是阈值和内存：前者决定召回质量，后者决定你会不会在迁移中途把 Redis 打挂。这两件事提前算清楚，剩下的都是体力活。

## 参考资料

- [Spring AI - Redis Vector Store](https://docs.spring.io/spring-ai/reference/api/vectordbs/redis.html)
- [Spring AI - Vector Databases](https://docs.spring.io/spring-ai/reference/api/vectordbs.html)
- [OpenAI - Vector embeddings](https://platform.openai.com/docs/guides/embeddings)
- [Redis - Vector search](https://redis.io/docs/latest/develop/ai/search-and-query/vectors/)

文 / 会编程的吕洞宾
