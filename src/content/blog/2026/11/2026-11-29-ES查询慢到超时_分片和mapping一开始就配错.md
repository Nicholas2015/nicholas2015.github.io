---
title: ES查询慢到超时_分片和mapping一开始就配错
date: 2026-11-29 21:37:08
tags: ["Java", "Elasticsearch", "Spring Boot"]
categories: java
---

# ES查询慢到超时_分片和mapping一开始就配错

> 订单查询接口上线三个月 P90 还是 60 毫秒，第四个月变成 900 毫秒，大促那天直接超时。集群 CPU 才 30%，堆内存空着一半，副本都健康，加两台机器毫无起色。
>
> 最后刨出的原因不在查询语句里：建索引时随手写了 5 个分片，商品名字段用了 text 还让它排序。ES 的索引结构建完就锁死，想改只能新建索引重灌数据。这篇不聊调查询，聊第一天怎么定对，以及错了怎么止血。

## 一、ES 的索引，改一次要付一次全量重灌的代价

**ES 的字段类型和主分片数在索引创建那一刻就固定了，之后没有任何一条命令能直接改。**

MySQL 里你觉得字段类型不合适，一条 `ALTER TABLE` 就改完了。ES 没这个待遇。把 text 改成 keyword？只能新建一个索引、把老数据 reindex 过去、再把别名切过去。分片数同理，虽然官方给了 split 和 shrink 两个 API，但它们限制多、要停机窗口，生产上基本还是走"重建"这条路。

打个比方：索引像一本已经印好的字典。你想调整字母顺序，不能拿笔在书上划，只能重印一本。

先把这个结构捋清楚，后面所有问题都从它长出来：

- **索引（index）**：逻辑上的"一张表"，比如 `orders`。
- **分片（shard）**：索引被切成若干份，每个分片是一个**完整的 Lucene 索引**。一台机器放不下就分散到多台。
- **segment**：分片内部的存储单位，**不可变**。写入不是改老文件，而是不断生成新 segment；删除只是打个标记，等 merge 的时候才真正清理掉。

理解了"分片是独立的小库、segment 不可变"，很多现象就不用猜了。查询要打到每个分片、merge 会吃 IO、删除不会立刻释放磁盘，全是这条链上的必然结果。

实际项目里，建索引这一步最容易踩的三个坑：

| 错误做法 | 表面现象 | 真正的根因 |
| --- | --- | --- |
| 分片数随手写，5 个或者 1 个 | 查询慢，或者加节点没效果 | 单分片过大，或者分片太多固定开销叠加 |
| 字符串字段一律 text | `term` 查不到、排序报错、聚合不准 | 分词打散了原文，text 默认没有列式存储 |
| 每秒 refresh + 逐条写入 | 写入吞吐低，查询毛刺多 | segment 生成太碎，merge 追不上 |

第三个坑是"能用但很难受"，前两个是"迟早要重灌数据"。所以下面重点讲分片和 mapping，refresh 放最后收尾。

## 二、原理：分片、mapping、refresh 各自在管什么

### 分片数决定一次查询要扫几个"小库"

**分片数同时决定了单次查询的固定开销和集群能扩展到什么程度，这是它最别扭的地方。**

ES 的查询默认是广播式的：一次搜索请求会打到索引的**所有主分片**（读可以被副本分担，但分片数不变），每个分片各自算一遍、返回自己的 top N，最后协调节点做归并。分片越多，这一层固定开销越大——每个分片一次 search 调用、一次线程池排队、一次结果归并。

两个极端都难受：

- **分片太少**：单分片一百多个 G，查询在单个分片里扫的范围大；更麻烦的是恢复——节点挂一台，几十分片的副本要重新同步，恢复时间按小时算。
- **分片太多**：比如日增 100MB 却建了 50 个分片，每个分片才几十兆。查询要打 50 个分片，固定开销比真正干活的时间还长；集群元数据膨胀，主节点压力也跟着上来。

官方文档给的经验区间是**单个分片 10GB 到 50GB**（见文末「Size your shards」）。落到实操，我一般按 30GB 一个分片估：

```
主分片数 = ceil(预计数据总量 ÷ 30GB)
然后把结果向上取整到「数据节点数」的整数倍
```

举个例子：三年订单数据估 300GB，3 台数据节点。300 ÷ 30 = 10，取整到 3 的倍数 → 12 个主分片，每台机器 4 个。这样单分片 25GB 左右，扩容时新增节点也能比较均匀地分走分片。

**副本解决的是并发读和高可用，不是单次查询速度。** 你原来一次查询要打 12 个分片，加了副本还是要打 12 个分片，只是这 12 个分片可以被更多线程并行处理。所以"查询慢就加机器"这句话，只在瓶颈是 CPU 打满的时候成立；如果瓶颈是分片数配错、单分片过大、或者归并阶段开销，加机器就是白花钱。文章开头那个案例就是这种情况。

再说路由。文档默认落在哪个分片，算法是 `hash(_id) % 主分片数`。这意味着：

- 按文档 id 查（`GET /orders/_doc/OD00000001`），只打一个分片，很快。
- 按 `status` 过滤、按 `userId` 过滤，因为不知道数据在哪个分片，只能打全部。

### mapping 决定查询能不能用上索引结构

**text 适合全文检索，keyword 适合精确匹配、排序和聚合，选错了不是慢，是查不出来。**

两者的区别说人话：

| | text | keyword |
| --- | --- | --- |
| 存什么 | 分词后的词条 | 整串原样 |
| 典型查询 | `match` 全文搜 | `term`、`terms` 精确匹配 |
| 排序 / 聚合 | 默认不支持 | 支持（有 doc_values） |
| 适合字段 | 商品标题、文章正文 | 订单号、状态、用户 ID、标签 |

`term` 查询为什么在 text 字段上查不到？因为 `term` 是"拿你给的值，直接去倒排表里找这个词条"，它不经过分词器。字段是 text 时，倒排表里存的是 `iphone`、`15`、`pro`、`max` 这些切开的词，你拿整句 `iPhone 15 Pro Max` 去匹配，当然一条都命不中。这是新手最常见的"查不到"，八成不是数据没写进去。

那商品名既要全文搜、又要精确匹配和排序怎么办？用**多字段（multi-field）**：主字段 text 负责分词检索，挂一个 keyword 子字段负责精确匹配和排序。后面代码里 `productName` 就是这么建的。

还有一个概念得提一句：**doc_values**。它是磁盘上的列式存储，排序和聚合靠它按列顺序扫，比回表快得多。keyword 默认开启，text 默认关闭——因为 text 开了会产生大量词条列，撑爆磁盘和内存。这也是为什么你拿 text 字段排序会看到 `Fielddata is disabled on text fields by default` 这个报错：临时把 `fielddata: true` 打开能绕过，但数据量一大就是堆内存炸弹，正确做法是加 keyword 子字段。

### refresh 决定"写完多久能查到"

**refresh 管的是可见性，translog 管的是不丢数据，这是两件事。**

一次写入的完整链路：

1. 文档先进入内存 buffer，同时写 translog。
2. translog 默认每个请求落一次盘，所以**返回成功就代表数据不会丢**。
3. 到了 refresh 时间点，buffer 里的文档生成一个新 segment，这时候**才能被搜到**。
4. 后台 merge 把一堆小 segment 合成大的，磁盘才真正释放。

默认 `refresh_interval` 是 1 秒。对搜索业务这很合适，用户刚下单就能搜到。但对批量导入就是灾难：每秒生成一个 segment，merge 线程全天在追，磁盘 IO 拉满，查询延迟跟着抖。

所以批量灌数据的标准做法是：导入前把 `refresh_interval` 调到 `30s` 甚至 `-1`，灌完再手动 refresh 一次、调回原值。这一点后面代码里就有体现。

## 三、实战：从建索引到零停机重建

先起一个单节点的 ES 用来跑示例，版本和依赖里的客户端保持一致就行：

```bash
docker run -d --name es-demo \
  -p 9200:9200 \
  -e discovery.type=single-node \
  -e ELASTIC_PASSWORD=changeme \
  -e xpack.security.enabled=true \
  docker.elastic.co/elasticsearch/elasticsearch:9.5.6
```

工程结构：

```
es-index-demo
└── src/main
    ├── java/com/example/esdemo
    │   ├── OrderSearchApplication.java
    │   ├── OrderDocument.java
    │   ├── OrderIndexAdmin.java
    │   ├── OrderBulkIndexer.java
    │   └── OrderSearchService.java
    └── resources/application.yml
```

### 3.1 依赖

用 Spring Boot 的 ES starter，它会自动把官方 `ElasticsearchClient` 注册成 Bean。没有用 Repository 那一套，是因为索引结构必须显式控制，交给注解推导反而不放心。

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
    <artifactId>es-index-demo</artifactId>
    <version>1.0.0</version>
    <name>es-index-demo</name>

    <properties>
        <java.version>21</java.version>
    </properties>

    <dependencies>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter</artifactId>
            <version>4.2.0</version>
        </dependency>
        <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter-data-elasticsearch</artifactId>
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

### 3.2 配置

```yaml
spring:
  application:
    name: es-index-demo
  elasticsearch:
    uris: http://127.0.0.1:9200
    username: elastic
    password: changeme
    connection-timeout: 3s

logging:
  level:
    com.example.esdemo: info
```

`uris` 是节点地址，多个用逗号隔开；`connection-timeout` 是建连超时，别配太小，容器网络抖动时容易误判节点挂了。

### 3.3 文档实体

字段和 mapping 一一对应。`createdAt` 用 ISO-8601 字符串，让 ES 自己按日期解析，省掉时区转换的麻烦。

```java
package com.example.esdemo;

public class OrderDocument {

    private String orderNo;
    private String userId;
    private String productName;
    private String status;
    private long amount;
    private String createdAt;

    public OrderDocument() {
    }

    public String getOrderNo() {
        return orderNo;
    }

    public void setOrderNo(String orderNo) {
        this.orderNo = orderNo;
    }

    public String getUserId() {
        return userId;
    }

    public void setUserId(String userId) {
        this.userId = userId;
    }

    public String getProductName() {
        return productName;
    }

    public void setProductName(String productName) {
        this.productName = productName;
    }

    public String getStatus() {
        return status;
    }

    public void setStatus(String status) {
        this.status = status;
    }

    public long getAmount() {
        return amount;
    }

    public void setAmount(long amount) {
        this.amount = amount;
    }

    public String getCreatedAt() {
        return createdAt;
    }

    public void setCreatedAt(String createdAt) {
        this.createdAt = createdAt;
    }
}
```

### 3.4 建索引：分片、mapping、别名一次定好

这段是全文最该抄走的部分。三个要点：显式写分片数、`productName` 用 text + keyword 子字段、创建时就绑上别名。

**别名（alias）是个索引的"马甲"。** 代码里永远查 `orders`，实际指向 `orders_v1`。将来要重建索引，把马甲换到 `orders_v2` 上就行，业务代码一行不用改，也不会有一秒查空。

```java
package com.example.esdemo;

import co.elastic.clients.elasticsearch.ElasticsearchClient;
import co.elastic.clients.elasticsearch.indices.CreateIndexRequest;
import co.elastic.clients.elasticsearch.core.ReindexResponse;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;

import java.io.IOException;

@Component
public class OrderIndexAdmin {

    public static final String ALIAS = "orders";
    public static final String V1 = "orders_v1";
    public static final String V2 = "orders_v2";

    private static final Logger log = LoggerFactory.getLogger(OrderIndexAdmin.class);

    private final ElasticsearchClient client;

    public OrderIndexAdmin(ElasticsearchClient client) {
        this.client = client;
    }

    public void createIfAbsent(String index, String alias) throws IOException {
        if (client.indices().exists(e -> e.index(index)).value()) {
            log.info("索引 {} 已存在，跳过创建", index);
            return;
        }

        CreateIndexRequest.Builder builder = new CreateIndexRequest.Builder()
                .index(index)
                .settings(s -> s
                        .numberOfShards("3")
                        .numberOfReplicas("1")
                        .refreshInterval(t -> t.time("5s")))
                .mappings(m -> m
                        .properties("orderNo", p -> p.keyword(k -> k.ignoreAbove(64)))
                        .properties("userId", p -> p.keyword(k -> k.ignoreAbove(128)))
                        .properties("productName", p -> p.text(t -> t
                                .analyzer("standard")
                                .fields("keyword", f -> f.keyword(k -> k.ignoreAbove(256)))))
                        .properties("status", p -> p.keyword(k -> k.ignoreAbove(32)))
                        .properties("amount", p -> p.long_(l -> l.index(true)))
                        .properties("createdAt", p -> p.date(d -> d
                                .format("strict_date_optional_time||epoch_millis"))));

        if (alias != null) {
            builder.aliases(alias, a -> a.isWriteIndex(true));
        }

        client.indices().create(builder.build());
        log.info("索引 {} 创建完成，别名 {} 已就绪", index, alias);
    }

    public void rebuild(String oldIndex, String newIndex, String alias) throws IOException {
        createIfAbsent(newIndex, null);

        ReindexResponse response = client.reindex(r -> r
                .source(s -> s.index(oldIndex))
                .dest(d -> d.index(newIndex))
                .waitForCompletion(true));
        log.info("reindex 完成，共迁移 {} 条文档", response.total());

        client.indices().updateAliases(u -> u
                .actions(a -> a.remove(x -> x.index(oldIndex).alias(alias)))
                .actions(a -> a.add(x -> x.index(newIndex).alias(alias))));
        log.info("别名 {} 已从 {} 切到 {}，旧索引先留着观察", alias, oldIndex, newIndex);
    }
}
```

拆开看几个关键点：

- `numberOfShards("3")`：示例数据量小，3 个分片足够。真按前面那个公式算，别照抄数字。
- `refreshInterval("5s")`：订单搜索不需要秒级可见，5 秒能把写入吞吐拉上来一截，也顺手演示了"这个参数不是随便定的"。
- `ignoreAbove`：超过这个长度的值不建索引。防止有人往 `orderNo` 塞一段备注把单个词条撑到几 KB，那会直接拖垮倒排表。
- `aliases(...).isWriteIndex(true)`：建索引时就把别名绑上，写入走别名，后面切索引才不会漏数据。
- `rebuild`：新索引建好 → reindex → 两次别名操作在**同一个请求里**提交，所以切换对外是原子的，不存在"新索引加了、旧的还没减"的中间态。

生产上数据量大时，`waitForCompletion(true)` 会阻塞很久，改成 `false` 拿 task id 轮询 `GET _tasks/{taskId}` 更稳妥。示例为了简单，同步跑完。

### 3.5 批量写入：一定要看 `errors`

```java
package com.example.esdemo;

import co.elastic.clients.elasticsearch.ElasticsearchClient;
import co.elastic.clients.elasticsearch.core.BulkResponse;
import co.elastic.clients.elasticsearch.core.bulk.BulkOperation;
import co.elastic.clients.elasticsearch.core.bulk.BulkResponseItem;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;

import java.io.IOException;
import java.util.ArrayList;
import java.util.List;

@Component
public class OrderBulkIndexer {

    private static final Logger log = LoggerFactory.getLogger(OrderBulkIndexer.class);
    private static final int BATCH_SIZE = 500;

    private final ElasticsearchClient client;

    public OrderBulkIndexer(ElasticsearchClient client) {
        this.client = client;
    }

    public int indexAll(String index, List<OrderDocument> orders) throws IOException {
        int success = 0;
        int rejected = 0;
        int failed = 0;

        for (int from = 0; from < orders.size(); from += BATCH_SIZE) {
            List<OrderDocument> batch = orders.subList(from, Math.min(from + BATCH_SIZE, orders.size()));
            List<BulkOperation> operations = new ArrayList<>(batch.size());
            for (OrderDocument order : batch) {
                operations.add(new BulkOperation.Builder()
                        .index(i -> i.index(index).id(order.getOrderNo()).document(order))
                        .build());
            }

            BulkResponse response = client.bulk(b -> b.operations(operations));
            if (!response.errors()) {
                success += operations.size();
                continue;
            }

            for (BulkResponseItem item : response.items()) {
                if (item.error() == null) {
                    success++;
                } else if (item.status() == 429) {
                    rejected++;
                    log.warn("写入被拒，队列满了，文档 {}", item.id());
                } else {
                    failed++;
                    log.error("文档 {} 写入失败: {} - {}", item.id(),
                            item.error().type(), item.error().reason());
                }
            }
        }

        client.indices().refresh(r -> r.index(index));
        log.info("批量写入结束: 成功={} 被拒={} 失败={}", success, rejected, failed);
        return success;
    }
}
```

这里最容易出事的不是循环，而是**只看 HTTP 200 就当成功**。Bulk 接口就算部分文档失败，整体也返回 200，失败明细藏在 `items` 里。少了这段遍历，你会得到一个"导完了，数据少一半"的诡异现场。

`429` 单独统计也有讲究：它不是数据有问题，是写入线程池队列满了，属于压力信号。看到它应该降批量、加退避，而不是重试同一条。

### 3.6 查询：term 走 keyword，聚合看 doc_values

```java
package com.example.esdemo;

import co.elastic.clients.elasticsearch.ElasticsearchClient;
import co.elastic.clients.elasticsearch._types.SortOrder;
import co.elastic.clients.elasticsearch._types.aggregations.StringTermsBucket;
import co.elastic.clients.elasticsearch.core.SearchResponse;
import co.elastic.clients.elasticsearch.core.search.Hit;
import org.springframework.stereotype.Service;

import java.io.IOException;
import java.util.ArrayList;
import java.util.List;

@Service
public class OrderSearchService {

    private final ElasticsearchClient client;

    public OrderSearchService(ElasticsearchClient client) {
        this.client = client;
    }

    public List<OrderDocument> searchPaid(String alias, String userId, String fromIso, int size)
            throws IOException {
        SearchResponse<OrderDocument> response = client.search(s -> s
                        .index(alias)
                        .size(size)
                        .query(q -> q.bool(b -> b
                                .filter(f -> f.term(t -> t.field("userId").value(userId)))
                                .filter(f -> f.term(t -> t.field("status").value("PAID")))
                                .filter(f -> f.range(r -> r.date(d -> d
                                        .field("createdAt")
                                        .gte(fromIso))))))
                        .sort(so -> so.field(fs -> fs.field("createdAt").order(SortOrder.Desc))),
                OrderDocument.class);

        return response.hits().hits().stream().map(Hit::source).toList();
    }

    public List<String> countByStatus(String alias) throws IOException {
        SearchResponse<OrderDocument> response = client.search(s -> s
                        .index(alias)
                        .size(0)
                        .aggregations("by_status", a -> a.terms(t -> t.field("status").size(10))),
                OrderDocument.class);

        List<String> result = new ArrayList<>();
        for (StringTermsBucket bucket : response.aggregations().get("by_status").sterms().buckets().array()) {
            result.add(bucket.key().stringValue() + " -> " + bucket.docCount());
        }
        return result;
    }
}
```

`searchPaid` 用的是 `filter` 而不是 `must`，因为这里不做相关性打分，只要"满足条件"。filter 的结果能被缓存，比 must 便宜。排序字段 `createdAt` 是 date 类型，走 doc_values，不碰 fielddata。

`countByStatus` 里 `size(0)` 是故意的：只要聚合结果，不要文档本身，省掉一次没必要的取回和反序列化。

### 3.7 启动类：一次跑通建索引、灌数据、查询

```java
package com.example.esdemo;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.CommandLineRunner;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.List;

@SpringBootApplication
public class OrderSearchApplication implements CommandLineRunner {

    private static final Logger log = LoggerFactory.getLogger(OrderSearchApplication.class);

    private final OrderIndexAdmin indexAdmin;
    private final OrderBulkIndexer bulkIndexer;
    private final OrderSearchService searchService;

    public OrderSearchApplication(OrderIndexAdmin indexAdmin,
                                  OrderBulkIndexer bulkIndexer,
                                  OrderSearchService searchService) {
        this.indexAdmin = indexAdmin;
        this.bulkIndexer = bulkIndexer;
        this.searchService = searchService;
    }

    public static void main(String[] args) {
        SpringApplication.run(OrderSearchApplication.class, args);
    }

    @Override
    public void run(String... args) throws Exception {
        if (args.length > 0 && "rebuild".equals(args[0])) {
            indexAdmin.rebuild(OrderIndexAdmin.V1, OrderIndexAdmin.V2, OrderIndexAdmin.ALIAS);
            return;
        }

        indexAdmin.createIfAbsent(OrderIndexAdmin.V1, OrderIndexAdmin.ALIAS);

        List<OrderDocument> orders = mockOrders(5000);
        int ok = bulkIndexer.indexAll(OrderIndexAdmin.V1, orders);
        log.info("写入成功 {} 条", ok);

        List<OrderDocument> paid = searchService.searchPaid(OrderIndexAdmin.ALIAS, "u-1001",
                Instant.now().minus(30, ChronoUnit.DAYS).toString(), 20);
        log.info("查到已支付订单 {} 条", paid.size());

        searchService.countByStatus(OrderIndexAdmin.ALIAS).forEach(log::info);
    }

    private List<OrderDocument> mockOrders(int count) {
        List<OrderDocument> list = new ArrayList<>(count);
        String[] statuses = {"CREATED", "PAID", "SHIPPED", "CLOSED"};
        for (int i = 0; i < count; i++) {
            OrderDocument order = new OrderDocument();
            order.setOrderNo("OD" + String.format("%08d", i));
            order.setUserId("u-" + (1000 + i % 200));
            order.setProductName("iPhone 15 Pro Max 256G 原色钛金属");
            order.setStatus(statuses[i % statuses.length]);
            order.setAmount(699900L + i);
            order.setCreatedAt(Instant.now().minus(i, ChronoUnit.MINUTES).toString());
            list.add(order);
        }
        return list;
    }
}
```

`mvn spring-boot:run` 跑起来，日志里能看到 5000 条写入成功、按状态聚合出四个桶。

验证索引结构对不对，别靠猜，直接看：

```bash
curl -s -u elastic:changeme "http://127.0.0.1:9200/orders_v1/_mapping?pretty"
curl -s -u elastic:changeme "http://127.0.0.1:9200/_cat/shards/orders_v1?v"
```

想演示零停机重建，改大 mapping 之后跑：

```bash
mvn spring-boot:run -Dspring-boot.run.arguments=rebuild
```

重建过程中，所有走 `orders` 别名的查询都还在正常工作，切完指向 `orders_v2`。

## 四、踩坑：四个真实会遇到的故障

### 坑 1：刚写进去的数据查不到

**现象**：批量导入后立刻查，一条没有；过几秒再查，全出来了。

**怎么发现**：查 `GET orders_v1/_settings` 看 `refresh_interval`，5s 就说明数据还在 buffer 里等刷。

**根因**：写成功只代表进了 translog，不代表可搜索。数据可见性由 refresh 控制。

**怎么修**：对即时性要求高的场景，写完调一次 `POST orders/_refresh`（代码里 `client.indices().refresh(...)` 就是干这个），或者查询时用 `refresh=wait_for`。别为了这个把 `refresh_interval` 改回 1s，那等于用写入吞吐换几秒钟的体感。

### 坑 2：`term` 查询死活查不到商品名

**现象**：`productName` 里明明有 `iPhone 15 Pro Max`，用 `term` 查整串，0 条。

**怎么发现**：`GET orders_v1/_mapping` 看字段类型，或者用 `GET orders_v1/_analyze` 看它被切成了什么词：

```bash
curl -s -u elastic:changeme -H 'Content-Type: application/json' \
  -d '{"analyzer":"standard","text":"iPhone 15 Pro Max"}' \
  "http://127.0.0.1:9200/orders_v1/_analyze?pretty"
```

输出是 `iphone`、`15`、`pro`、`max` 四个词条，整串根本不在倒排表里。

**根因**：text 字段存的是分词后的词条，`term` 不做分词。

**怎么修**：精确匹配查 `productName.keyword`，全文检索用 `match` 查 `productName`。代码里的多字段设计就是为了让两种查询都能走。

### 坑 3：排序报 `Fielddata is disabled on text fields by default`

**现象**：按 `productName` 排序，接口 500，异常信息就是这句。

**根因**：text 默认没有 doc_values，排序需要把词条全加载进堆内存（fielddata），那个开销是按字段基数指数级涨的。

**怎么修**：正确做法是加 keyword 子字段，排 `productName.keyword`。有人图快在 mapping 里加 `"fielddata": true`，小数据量看不出问题，数据一多就是堆内存爆炸 + 频繁 Full GC 的标准剧本。

### 坑 4：Bulk 返回 200，数据却少了一截

**现象**：导入脚本没报错，索引里文档数比源数据少两三成。

**怎么发现**：先对数 `GET _cat/indices/orders_v1?v&h=index,docs.count`，再翻日志里有没有 `429`。同时看写入线程池：

```bash
curl -s -u elastic:changeme "http://127.0.0.1:9200/_cat/thread_pool/write?v&h=node_name,active,queue,rejected"
```

`rejected` 在涨，就是写入队列打满了。

**根因**：批量太大 + 并发太高，写入线程池队列撑爆，ES 直接拒掉部分请求，而拒掉的明细只在 `items` 的 `error` 字段里。

**怎么修**：三件事一起做——批量降到 500 到 1000 条、限制并发、遇到 429 指数退避重试。另外务必像示例代码那样逐条检查 `item.error()`，别只看 HTTP 状态码。

## 五、选型：什么时候该上 ES，什么时候别硬上

**数据量不到千万级、查询就是几个字段的等值条件，MySQL 的联合索引完全够用，上 ES 是给自己加运维负担。**

判断标准可以粗暴一点：

- 需要**全文检索**（`LIKE '%关键词%'` 已经慢到不能忍）→ ES 值得上。
- 需要**多条件组合筛选 + 排序 + 聚合**，且数据量大 → ES 值得上。
- 需要**强事务**、频繁 `UPDATE` 同一行、多表 join → 别把 ES 当主库，它不擅长。
- 只是"数据量大想查快点" → 先看索引和 SQL，八成不是 ES 的活儿。

分片规划可以按这个粗表起步：

| 预计数据总量 | 主分片数参考 | 说明 |
| --- | --- | --- |
| < 50GB | 1~2 | 一个分片够用，别为了"看起来专业"建 10 个 |
| 50GB ~ 300GB | 3~10 | 按 30GB/分片估，取节点数倍数 |
| > 300GB | 按公式算，考虑按时间分索引 | 单索引太大就该拆，配合别名 + 生命周期管理滚动 |

数据按天/按月增长的日志类场景，别用一个巨型索引硬扛。按时间建 `orders_2026_11`，前面用别名统一入口，老索引定期归档删除——这套组合比调分片参数有效得多。

至于 ES 和 OpenSearch 怎么选：本质是许可证分叉。团队已经有一套 ES 的监控、备份、运维经验，就继续用 ES；对许可证有硬要求再看 OpenSearch。为这个换栈，迁移成本远大于那点差异。

## 六、总结

ES 的性能问题，大部分在写第一行查询语句之前就已经决定了。分片数定错，后面怎么调查询都是隔靴搔痒；mapping 定错，数据灌进去就开始还债。

三句话记住：

- **分片按 30GB 一个估，向上取整到节点数倍数。** 副本扩并发，不降单次查询延迟。
- **要精确匹配、排序、聚合的字段，必须是 keyword。** text 只用来做全文检索，多字段组合能同时满足两种需求。
- **refresh 管可见，translog 管不丢。** 批量导入把 refresh 调大，导完再刷。

已经配错了也别慌：新建正确索引、reindex 灌过去、别名原子切换，业务无感。这套流程走顺了，改 mapping 就跟改个配置差不多。

## 参考资料

- [Size your shards](https://www.elastic.co/guide/en/elasticsearch/reference/current/size-your-shards.html)
- [Tune for indexing speed](https://www.elastic.co/guide/en/elasticsearch/reference/current/tune-for-indexing-speed.html)
- [Mapping](https://www.elastic.co/guide/en/elasticsearch/reference/current/mapping.html)
- [Text field type](https://www.elastic.co/guide/en/elasticsearch/reference/current/text.html)
- [Keyword field type](https://www.elastic.co/guide/en/elasticsearch/reference/current/keyword.html)
- [Aliases](https://www.elastic.co/guide/en/elasticsearch/reference/current/aliases.html)
- [Bulk API](https://www.elastic.co/guide/en/elasticsearch/reference/current/docs-bulk.html)

文 / 会编程的吕洞宾
