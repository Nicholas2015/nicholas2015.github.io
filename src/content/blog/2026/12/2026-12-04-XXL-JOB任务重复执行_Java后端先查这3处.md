---
title: XXL-JOB任务重复执行，Java后端先查这3处
date: 2026-12-04 21:02:06
tags: ["XXL-JOB", "Java", "Spring Boot", "任务调度"]
categories: java
---

# XXL-JOB任务重复执行，Java后端先查这3处

定时任务只配了一条，日志里两台机器却同时在跑；对账跑了两遍，同一个账户被加了两次钱。打开 XXL-JOB 的调度中心，任务状态一片绿色，看不出任何异常。这类「重复执行」很少是框架抽风，九成是分片、注册、重试这三处里有一处配歪了。这篇从调度原理讲到能跑起来的最小工程，把这三种情况一次说清。

## 一、这个问题到底是什么

XXL-JOB 里只有三个角色：调度中心（xxl-job-admin）、执行器（你的 Spring Boot 应用）、任务处理器（一个加了 `@XxlJob` 注解的方法）。

调度中心是排班经理，负责到点喊人；执行器是车间的班组，收到通知后在本机开线程干活；处理器是具体工序，比如对账、归档、发券。**重复执行，本质是「同一道工序被安排给了两个班组，或者同一个班组干了两遍」。**

排班经理不碰业务代码，它只知道两件事：这个任务归哪个执行器组（AppName），这个组里有哪些机器地址。所以重复问题一定出在「组里有几台机器」「发给谁」「干失败了怎么办」这三件事上。

先把三种常见现象分开，因为它们的病因完全不同：

| 现象 | 日志特征 | 常见病因 |
| --- | --- | --- |
| 两台机器同时处理全量数据 | 两台都打印「处理 10000 条」 | 分片广播任务没按 shardIndex 过滤 |
| 同一台机器一秒内跑两次 | 同一 IP 出现两条执行记录 | 执行器重复注册，或手动触发叠加 cron |
| 失败后数据被处理两遍 | 调度日志有「失败重试」 | 重试次数大于 0，业务代码不幂等 |

还有三个问题，配任务之前必须先想清楚：

- 调度中心自己挂了，任务还跑不跑？
- 应用部署 3 个实例，同一个任务会不会被触发 3 次？
- 执行失败之后怎么补，补的时候怎么保证不重复？

这三个问题答不上来，配出来的任务迟早出事。

## 二、底层原理到底怎么回事

**XXL-JOB 的调度模型很直接：调度中心主动用 HTTP 调用执行器。** 调度中心扫数据库里到点的任务，挑一台执行器，发一个 HTTP 请求过去，执行器在本机起线程跑处理器。整条链路里没有消息队列，也没有注册中心，只有数据库和 HTTP。

### 1. 一次调度到底走了哪几步

1. 调度中心的时间轮线程每隔几秒扫一次 `xxl_job_info` 表，找出 `trigger_next_time` 已经到点的任务。
2. 按任务配置的路由策略，从 `xxl_job_group` 对应的执行器地址列表里挑一台。
3. 向这台机器的 `/run` 接口发 HTTP 请求，带上任务 ID、参数、超时时间。
4. 执行器收到请求，把任务丢进本机的 JobThread 队列，立刻返回「收到」。
5. JobThread 真正执行 `@XxlJob` 方法，把日志写本地文件，跑完再把结果回调给调度中心。

注意第 4 步：执行器是「先应答、后执行」。所以调度中心显示「调度成功」，只代表通知送到了，不代表业务跑成功了。排查问题时，调度日志和执行日志要分开看。

### 2. 路由策略决定「发给谁」

普通任务在多实例部署时，默认只会发给其中一台，不会全员都发。这是很多人误解的地方。

| 路由策略 | 行为 | 适用场景 |
| --- | --- | --- |
| 第一个 | 永远选地址列表第一台 | 任务量小，想固定机器 |
| 轮询 | 依次轮着发 | 均摊压力 |
| 随机 | 随机挑一台 | 无状态任务 |
| 一致性哈希 | 按参数哈希固定到某台 | 需要本地缓存命中 |
| 故障转移 | 失败后换一台重试 | 机器可能挂 |
| 忙碌转移 | 挑空闲的执行器 | 任务耗时差异大 |
| 分片广播 | 发给组内所有机器 | 大数据量并行处理 |

「分片广播」是唯一会让所有机器都收到的策略。执行器收到后，通过 `XxlJobHelper.getShardIndex()` 拿到自己的编号（从 0 开始），`getShardTotal()` 拿到总数。**框架只负责通知全员，怎么切数据是你自己的事。** 不按编号过滤，每台机器就会各跑一遍全量——这就是最常见的重复。

换句话说，同一个任务配普通路由策略，3 台实例只会被触发一次；配了分片广播才会 3 台都收到，每台只该处理三分之一。会重复的从来不是「实例多」，而是分片没过滤，或者同一实例被注册成了两条地址。

### 3. 执行器注册：地址是唯一身份

执行器启动后会向调度中心注册，注册的 key 是「AppName + 地址」。地址默认由网卡 IP 加端口自动拼出来，也可以用 `xxl.job.executor.address` 手动指定。

问题就出在这里：容器部署时，自动取到的是容器内网 IP，运维又手动填了宿主机 IP，调度中心的执行器列表里就会出现两条指向同一台机器的地址。普通任务轮询到两条地址时，会往同一个进程发两次；分片广播时，`shardTotal` 也会被算大，分片逻辑直接错乱。

### 4. 失败重试是在执行器里做的

任务配置里的「失败重试次数」，不是调度中心重新发 HTTP，而是执行器的 JobThread 在捕获异常后，自己再跑一遍。重试期间任务状态一直是「运行中」，只有全部重试都失败了才回调失败。

**重试的前提是业务幂等。** 一段「查出待处理订单 → 逐条更新状态」的代码，如果更新到第 500 条时抛异常，重试会从第 1 条重新开始，前 500 条就被处理了两次。框架不背这个锅。

### 5. 调度中心挂了，任务还跑不跑

直接回答：**已经在跑的任务会跑完，没到点的任务不会再触发。**

执行器是独立进程，任务线程已经在本地跑起来了，调度中心挂了它感知不到，会继续执行到结束，日志照写本地。但 cron 到点时没有调度中心来发通知，新任务就不会启动。调度中心恢复后也不会补跑漏掉的调度点——XXL-JOB 没有 Quartz 那种 misfire 补偿机制。

调度中心自己可以集群部署，多个 admin 节点连同一个数据库，通过 `xxl_job_lock` 表的行锁选出唯一一个节点来扫任务，所以集群不会重复触发。但数据库挂了，整个调度就停了。这就是它和 Quartz 最大的区别：Quartz 把调度逻辑放在应用里，XXL-JOB 把调度逻辑放在中心。

对关键任务，这个特性意味着你必须有一条兜底：要么业务侧有对账补偿，要么用「调度中心 + 手动补跑」的流程兜住。

### 6. 失败之后怎么补，还不重复

补偿分三层，别混在一起：

1. **自动重试**：任务配置里的失败重试次数，适合网络抖动这类瞬时故障。前提是幂等，通常给 1 到 2 次就够。
2. **告警加人工**：重试耗尽后，调度中心可以配邮件告警。人看到告警去点「执行一次」，这是最常见的补跑方式。
3. **定时补偿任务**：再挂一个低频任务，扫业务表里状态还是「待处理」且超过 N 分钟的记录，重新处理。这层最可靠，因为它不依赖调度中心记住什么。

不重复的关键是幂等键。落库用唯一索引，更新用状态条件（`WHERE status = 'PAID'`），跨服务的操作加分布式锁或者去重表。三选一，别都不做。

## 三、实战：手把手写代码

下面这个工程可以直接复制运行：一个对账任务（带幂等），一个分片归档任务（演示正确用法），一个执行器配置类。

### 第 0 步：把调度中心跑起来

从 XXL-JOB 官方文档给出的 Release 页面下载发行包，解压后先建库：

```bash
tar -zxvf xxl-job-3.5.0.tar.gz
cd xxl-job-3.5.0
# 先打包出调度中心的 jar
mvn clean package -Dmaven.test.skip=true
# 官方建表脚本在 doc/db/tables_xxl_job.sql，里面已经建好 xxl_job 库
mysql -uroot -p < doc/db/tables_xxl_job.sql
```

启动调度中心，数据库地址和 accessToken 用命令行参数覆盖，不用改配置文件：

```bash
java -jar xxl-job-admin/target/xxl-job-admin-3.5.0.jar \
  --spring.datasource.url="jdbc:mysql://127.0.0.1:3306/xxl_job?useUnicode=true&characterEncoding=utf8&serverTimezone=Asia/Shanghai" \
  --spring.datasource.username=root \
  --spring.datasource.password=root \
  --xxl.job.accessToken=default_token
```

浏览器打开 `http://localhost:8080/xxl-job-admin`，默认账号 `admin/123456`。生产环境第一件事是改这个密码，第二件事是改 accessToken。

### 第 1 步：完整的 pom.xml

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
    <artifactId>xxl-job-demo</artifactId>
    <version>1.0.0</version>
    <name>xxl-job-demo</name>
    <description>XXL-JOB executor demo</description>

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
            <groupId>com.xuxueli</groupId>
            <artifactId>xxl-job-core</artifactId>
            <version>3.5.0</version>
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

`xxl-job-core` 只依赖 `spring-context`、Netty、Gson、Groovy 这些基础库，不绑定 Web 框架。用 Spring Boot 的 Web 容器配合它没有问题。

### 第 2 步：application.yml

```yaml
server:
  port: 8081

spring:
  application:
    name: xxl-job-demo
  datasource:
    url: jdbc:mysql://127.0.0.1:3306/xxl_demo?useUnicode=true&characterEncoding=utf8&serverTimezone=Asia/Shanghai&useSSL=false&allowPublicKeyRetrieval=true
    username: root
    password: root
    driver-class-name: com.mysql.cj.jdbc.Driver

xxl:
  job:
    admin:
      addresses: http://127.0.0.1:8080/xxl-job-admin
    accessToken: default_token
    executor:
      appname: xxl-job-demo-executor
      address: ""
      ip: ""
      port: 9999
      logpath: ./logs/xxl-job
      logretentiondays: 30
```

几个容易配错的点，逐个说清：

- `admin.addresses`：调度中心地址，多个用英文逗号分隔；集群部署时写全，执行器会轮流上报。
- `accessToken`：调度中心和执行器必须完全一致，不一致的表现是执行器注册不上，日志里报 401。
- `appname`：执行器分组名，调度中心「执行器管理」里新建的 AppName 必须和它一字不差。**这个名字改错，任务永远调不到。**
- `address`：留空表示自动注册。容器里建议手动填宿主机可访问地址，避免注册成容器内网 IP。
- `ip`：留空表示自动取网卡 IP，和 `address` 不要同时乱填，否则会出现两条注册记录。
- `port`：执行器内置 Netty 服务的端口，不是应用端口 8081。同一台宿主机上跑两个执行器实例，不能都占 9999。
- `logpath`：执行日志本地目录，调度中心查看日志时是按这个路径读的，容器部署要挂持久卷。

### 第 3 步：执行器配置类

```java
package com.example.xxljobdemo.config;

import com.xxl.job.core.executor.impl.XxlJobSpringExecutor;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration
public class XxlJobConfig {

    private static final Logger log = LoggerFactory.getLogger(XxlJobConfig.class);

    @Value("${xxl.job.admin.addresses}")
    private String adminAddresses;

    @Value("${xxl.job.accessToken}")
    private String accessToken;

    @Value("${xxl.job.executor.appname}")
    private String appname;

    @Value("${xxl.job.executor.address:}")
    private String address;

    @Value("${xxl.job.executor.ip:}")
    private String ip;

    @Value("${xxl.job.executor.port}")
    private int port;

    @Value("${xxl.job.executor.logpath}")
    private String logPath;

    @Value("${xxl.job.executor.logretentiondays}")
    private int logRetentionDays;

    @Bean
    public XxlJobSpringExecutor xxlJobExecutor() {
        log.info(">>>>>>>>>>> xxl-job executor init, appname={}", appname);
        XxlJobSpringExecutor executor = new XxlJobSpringExecutor();
        executor.setAdminAddresses(adminAddresses);
        executor.setAccessToken(accessToken);
        executor.setAppname(appname);
        executor.setAddress(address);
        executor.setIp(ip);
        executor.setPort(port);
        executor.setLogPath(logPath);
        executor.setLogRetentionDays(logRetentionDays);
        return executor;
    }
}
```

`XxlJobSpringExecutor` 实现了 Spring 的初始化回调，Bean 创建完会自动启动注册线程和 Netty 服务，不需要你手动调 start。应用关闭时会自动注销，这一点比自己写定时器省心。

### 第 4 步：启动类

```java
package com.example.xxljobdemo;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class XxlJobDemoApplication {

    public static void main(String[] args) {
        SpringApplication.run(XxlJobDemoApplication.class, args);
    }
}
```

### 第 5 步：幂等的对账任务

建两张表，对账记录表靠唯一索引防重，订单表给分片任务用：

```sql
CREATE DATABASE IF NOT EXISTS xxl_demo DEFAULT CHARSET utf8mb4;
USE xxl_demo;

CREATE TABLE IF NOT EXISTS reconcile_record (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    biz_date DATE NOT NULL COMMENT '对账业务日期',
    status VARCHAR(16) NOT NULL COMMENT 'RUNNING/DONE/FAILED',
    created_at DATETIME NOT NULL,
    updated_at DATETIME NULL,
    PRIMARY KEY (id),
    UNIQUE KEY uk_biz_date (biz_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='对账执行记录';

CREATE TABLE IF NOT EXISTS orders (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    user_id BIGINT UNSIGNED NOT NULL,
    amount DECIMAL(12,2) NOT NULL,
    status VARCHAR(16) NOT NULL COMMENT 'PAID/ARCHIVED',
    created_at DATETIME NOT NULL,
    updated_at DATETIME NULL,
    PRIMARY KEY (id),
    KEY idx_status_id (status, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='订单表';
```

任务代码用「先抢记录、再干活」的顺序：插入成功才执行，插入冲突说明今天已经有人干过，直接退出。失败时把状态改成 FAILED，下次重试还能重新抢到。

```java
package com.example.xxljobdemo.job;

import com.xxl.job.core.context.XxlJobHelper;
import com.xxl.job.core.handler.annotation.XxlJob;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

import java.time.LocalDate;

@Component
public class ReconcileJob {

    private static final Logger log = LoggerFactory.getLogger(ReconcileJob.class);

    private final JdbcTemplate jdbcTemplate;

    public ReconcileJob(JdbcTemplate jdbcTemplate) {
        this.jdbcTemplate = jdbcTemplate;
    }

    @XxlJob("reconcileJob")
    public void reconcile() {
        String param = XxlJobHelper.getJobParam();
        LocalDate bizDate = (param == null || param.isBlank())
                ? LocalDate.now().minusDays(1)
                : LocalDate.parse(param.trim());

        int claimed = jdbcTemplate.update(
                "INSERT IGNORE INTO reconcile_record(biz_date, status, created_at) VALUES (?, 'RUNNING', NOW())",
                bizDate);

        if (claimed == 0) {
            claimed = jdbcTemplate.update(
                    "UPDATE reconcile_record SET status = 'RUNNING', updated_at = NOW() WHERE biz_date = ? AND status = 'FAILED'",
                    bizDate);
        }

        if (claimed == 0) {
            log.info("bizDate={} 已对账完成，本次跳过", bizDate);
            XxlJobHelper.handleSuccess("already done: " + bizDate);
            return;
        }

        try {
            int matched = jdbcTemplate.update(
                    "UPDATE orders o JOIN reconcile_record r ON r.biz_date = ? " +
                            "SET o.status = 'ARCHIVED', o.updated_at = NOW() " +
                            "WHERE o.status = 'PAID' AND DATE(o.created_at) = r.biz_date",
                    bizDate);

            jdbcTemplate.update(
                    "UPDATE reconcile_record SET status = 'DONE', updated_at = NOW() WHERE biz_date = ?",
                    bizDate);

            log.info("bizDate={} 对账完成，处理 {} 条", bizDate, matched);
            XxlJobHelper.handleSuccess("matched=" + matched);
        } catch (Exception e) {
            jdbcTemplate.update(
                    "UPDATE reconcile_record SET status = 'FAILED', updated_at = NOW() WHERE biz_date = ?",
                    bizDate);
            log.error("bizDate={} 对账失败", bizDate, e);
            XxlJobHelper.handleFail("reconcile failed: " + e.getMessage());
        }
    }
}
```

关键在 `INSERT IGNORE` 和那个唯一索引。两台机器同时被触发，只有一台能插入成功，另一台拿到 0 行影响，直接走「已对账完成」分支。这比 Redis 分布式锁少一个依赖，也不怕锁超时。

任务参数留空时默认对昨天，也可以在调度中心传一个 `YYYY-MM-DD` 格式的日期补跑。补跑同一天不会重复执行，因为唯一索引拦着。

### 第 6 步：分片广播的正确写法

归档任务的数据量大，单机跑要几十分钟，适合分片。核心只有一句：**按主键区间取模，只处理属于自己编号的数据。**

```java
package com.example.xxljobdemo.job;

import com.xxl.job.core.context.XxlJobHelper;
import com.xxl.job.core.handler.annotation.XxlJob;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

import java.util.List;
import java.util.stream.Collectors;

@Component
public class OrderArchiveShardJob {

    private static final Logger log = LoggerFactory.getLogger(OrderArchiveShardJob.class);

    private static final long PAGE_SIZE = 1000L;

    private final JdbcTemplate jdbcTemplate;

    public OrderArchiveShardJob(JdbcTemplate jdbcTemplate) {
        this.jdbcTemplate = jdbcTemplate;
    }

    @XxlJob("orderArchiveShardJob")
    public void archive() {
        int shardIndex = XxlJobHelper.getShardIndex();
        int shardTotal = XxlJobHelper.getShardTotal();

        Long maxId = jdbcTemplate.queryForObject("SELECT COALESCE(MAX(id), 0) FROM orders", Long.class);
        if (maxId == null || maxId == 0) {
            XxlJobHelper.handleSuccess("no data");
            return;
        }

        long archived = 0L;
        long step = PAGE_SIZE * shardTotal;

        for (long start = shardIndex * PAGE_SIZE; start <= maxId; start += step) {
            long end = start + PAGE_SIZE;

            List<Long> ids = jdbcTemplate.queryForList(
                    "SELECT id FROM orders WHERE id >= ? AND id < ? AND status = 'PAID' ORDER BY id",
                    Long.class, start, end);

            if (ids.isEmpty()) {
                continue;
            }

            String placeholders = ids.stream().map(id -> "?").collect(Collectors.joining(","));
            String sql = "UPDATE orders SET status = 'ARCHIVED', updated_at = NOW() WHERE id IN (" + placeholders + ")";
            int updated = jdbcTemplate.update(sql, ids.toArray());

            archived += updated;
            log.info("shardIndex={}, shardTotal={}, range=[{},{}) updated={}",
                    shardIndex, shardTotal, start, end, updated);
        }

        XxlJobHelper.handleSuccess("shard " + shardIndex + "/" + shardTotal + " archived=" + archived);
    }
}
```

这里的取模方式是按「页」取模，不是按「行」取模。第 0 片拿 `[0,1000)`、`[3000,4000)`，第 1 片拿 `[1000,2000)`、`[4000,5000)`，每片处理的区间互不重叠。如果写成 `start = 0; start < maxId; start += PAGE_SIZE` 再在循环里 `if (id % shardTotal != shardIndex) continue`，逻辑也能对，但每台机器都要扫全表，分片就失去意义了。

### 第 7 步：在调度中心配任务

启动应用后，去调度中心做两件事：

1. **执行器管理 → 新增**：AppName 填 `xxl-job-demo-executor`，名称随便写，注册方式选「自动注册」。保存后等十几秒，下面应该出现你的机器地址。看不到地址，就是网络不通或者 accessToken 不一致。
2. **任务管理 → 新增**：执行器选刚建的那个，JobHandler 填 `reconcileJob`（必须和方法上注解的值完全一致），Cron 填 `0 0 2 * * ?`，路由策略选「第一个」，阻塞策略选「单机串行」，失败重试次数填 2，任务参数留空。

归档任务再建一条，JobHandler 填 `orderArchiveShardJob`，路由策略选「分片广播」。这时如果有 3 台执行器，每台都会收到请求，各自处理三分之一。

## 四、踩坑经验和最佳实践

### 坑一：分片广播当成普通任务用

现象：3 台机器，归档任务跑完，日志里每台都打印「archived=10000」，实际只该有 10000 条数据，结果更新了三遍。

怎么发现：调度日志里看任务的路由策略，再看执行日志里有没有打印 `shardIndex`。代码里根本没调 `getShardIndex()`，那就是全员跑全量。

根因：分片广播只负责「通知全员」，数据切分是业务代码的责任。框架不会帮你过滤。

修法：按上面的区间取模改写，并且把 `shardIndex/shardTotal` 打进日志，出问题一眼能看出来。

### 坑二：执行器重复注册，同一台机器被算两次

现象：只有一台机器，任务日志里却在同一秒出现两条执行记录；分片任务里 `shardTotal=2`，但实际只有一台机器。

怎么发现：调度中心「执行器管理」里点开执行器，地址列表出现两条指向同一台机器的地址，一条是容器 IP，一条是宿主 IP。

根因：容器里自动取了内网 IP，同时 `xxl.job.executor.address` 又填了外网地址。注册 key 是地址，两条地址就是两个实例。

修法：容器部署时固定 `address` 为宿主可访问地址，`ip` 留空；或者干脆都留空，让 Pod 用固定 IP。改完重启，去调度中心删掉那条脏地址。

### 坑三：任务耗时超过调度间隔，还配了「覆盖之前调度」

现象：任务每 5 分钟跑一次，单次要 8 分钟，日志里上一轮跑到一半就没了下文，下一轮又从头发车，数据被处理两遍。

怎么发现：调度日志里两次「调度成功」的间隔是 5 分钟，但执行日志显示单次耗时 8 分钟。阻塞策略那一栏写着「覆盖之前调度」。

根因：「覆盖之前调度」会中断上一轮线程再启动新一轮，中断点之前的业务已经提交，重跑自然重复。

修法：耗时不可控的任务用「单机串行」，让它排队；确实要并发的，先把幂等做扎实。任务耗时长期大于间隔，说明该拆分或者改分片了。

### 坑四：失败重试次数配了 3，业务却不幂等

现象：任务偶尔失败，调度日志显示重试 3 次后成功，但数据库里同一条记录被插了 3 条。

怎么发现：调度日志的「执行备注」里有重试记录，业务表没有唯一约束。

根因：重试是执行器在本机重新跑整个方法，不是从断点继续。

修法：重试次数只给幂等任务配。落库一律带唯一键，更新一律带状态条件（`WHERE status = 'PAID'`），不要写「先查再改」的两步操作。

### 几条固定习惯

- AppName 跟着应用走，不要带机器名、不要带环境后缀，否则一组变多组。
- 所有任务默认「单机串行」，确认幂等后再改「丢弃后续调度」。
- 关键任务必须有一张执行记录表，靠唯一键防重，别只信调度中心的状态。
- 调度中心和执行器部署在同一时区，服务器开 NTP。时间偏几分钟，cron 就会漂。
- 执行日志目录挂持久卷，出问题第一现场就在那里。

## 五、性能对比和技术选型

单机调度能力上，XXL-JOB 的瓶颈不在执行器，而在调度中心的数据库和触发线程池。几千个任务、秒级触发没问题；上万任务、毫秒级精度就不合适了。

| 方案 | 调度中心 | 存储 | 分片 | 运维成本 | 适合规模 |
| --- | --- | --- | --- | --- | --- |
| XXL-JOB | 有，需独立部署 | MySQL | 广播分片 | 中 | 几十到几千任务，国内团队首选 |
| Quartz | 无，嵌在应用里 | 内存或 JDBC | 无原生分片 | 低 | 单应用少量定时任务 |
| JobRunr | 无，嵌在应用里 | 关系库/Redis | 无 | 低 | 中小项目，想少一个组件 |
| PowerJob | 有 | 关系库 | 支持，功能更重 | 中高 | 复杂依赖、工作流编排 |

我的建议很直接：团队已经在用 MySQL、需要可视化管理界面和分片，选 XXL-JOB，别自己造。只有一个 Spring Boot 应用、任务不到十个，用 `@Scheduled` 加数据库锁就够，上调度中心是浪费。任务之间有依赖、要编排 DAG，再考虑 PowerJob 这类更重的方案。

XXL-JOB 的短板也说清楚：调度中心是单点（虽然能集群），依赖数据库；没有 misfire 补偿；分片逻辑要自己写；执行器版本和调度中心版本要匹配。这些不是 bug，是设计取舍。

## 六、总结

重复执行从来不是玄学，就三处：分片没过滤、执行器注册重了、失败重试撞上不幂等。

判断顺序也给你：先看执行器列表有几条地址，再看任务路由策略是不是分片广播，最后看调度日志里有没有重试记录。三步走完，基本就定位了。

调度中心挂了任务还跑不跑？跑完手上的，不再接新的，漏掉的不会补。这句话值得写进你的运维手册——它决定了你要不要给关键任务加一条对账兜底。

## 参考资料

- [XXL-JOB 官方文档](https://www.xuxueli.com/xxl-job/)
- [xxl-job-core - Maven Central](https://central.sonatype.com/artifact/com.xuxueli/xxl-job-core)

文 / 会编程的吕洞宾
