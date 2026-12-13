---
title: AI写SQL老出错_Java四道护栏兜住它
date: 2026-12-07 10:33:57
tags: ["AI", "Spring AI", "Text-to-SQL", "MySQL"]
categories: ai
---

# AI写SQL老出错_Java四道护栏兜住它

> 业务同事丢来一句话：「帮我看看上个月华东区退货最多的十个商品」。你本来打开 Navicat 手动写 SQL，现在想让 AI 直接查库——听起来简单，把建表语句往 prompt 里一塞就完事。真跑起来你会发现：表一多模型就开始编字段，SQL 语法全对但业务口径全错，最要命的是它真敢给你生成 DELETE。这篇文章讲清楚一件事：Text-to-SQL 不是写 prompt，是一条带校验的管线，四道关卡一层层兜。

## 一、这个问题到底是什么

结论先说：把数据库结构原样丢给大模型，它给出的 SQL 大概率能执行，但结果不可信。

这不是模型能力问题，是信息问题。模型看到的只有字段名和类型，看不到你脑子里的业务约定。具体会翻在这五个地方：

**上下文被稀释。** 一个跑了五年的电商库，180 张表，全量 DDL 塞进去六万多 token。模型的注意力是有限的，表越多，它越容易把订单表和订单明细表的外键记串。你看着它写出来的 JOIN 挺像回事，跑出来数字对不上。

**同名字段不同含义。** status 在订单表里是支付状态，在物流表里是配送状态，在售后表里又变成工单状态。schema 里就一个 status，模型凭什么知道该用哪个？它只能猜，猜错了一半。

**不知道列里存的是什么值。** 模型默认地区存的是 east、west，实际你库里存的是「华东」「华南」。于是它写出 where region = 'east'，查询不报错，返回 0 行。**返回 0 行比报错难查十倍**——报错至少告诉你哪里错了，0 行只会让你怀疑数据没同步。

**不懂业务口径。** 「上个月销售额」是自然月还是滚动 30 天？含不含退款？含不含运费？这些在 DDL 里一个字都没有。模型会按最朴素的理解写，写出来的数字跟你财务报表差 8%。

**安全问题。** 这是最不该出但最容易出的。有人把生产库的读写账号配给了 AI，模型在一次「清理测试数据」的对话里生成 DELETE，工具层照着执行了。

前四个问题，靠换更强的模型解决不了多少。第五个问题，靠 prompt 里写「不要删数据」也挡不住。

所以工程上的重点不是「让模型写对」，而是三件事：让错的 SQL 写不出来、让危险的 SQL 跑不出去、让错误的答案一眼能看出来。

## 二、底层原理到底怎么回事

成熟的做法是一条四层管线：Schema 召回 → SQL 生成 → 静态校验 → 执行反馈。每一层解决一个特定的失败模式。

### 第一层：Schema 召回，只给模型看它需要的表

这一层的目标是省 token，更是提准确率。做法是两阶段：

第一阶段，只把「表名 + 表注释」的清单给模型，让它挑出跟问题相关的 5 到 8 张表。180 张表的清单大概两千 token，比全量 DDL 便宜三十倍，模型的选择准确率也高得多——它只需要判断「这个问题跟哪些表有关」，不需要同时理解所有字段。

第二阶段，只把挑中那几张表的字段拉出来。顺手做两件裁剪：一是去掉 created_at、updated_by、is_deleted 这类审计字段，模型用不上还占地方；二是给低基数列（status、region、category 这种取值很少的列）采样一批真实值，直接写进 schema 卡片。

值域采样这一步收益特别大。给模型看到 region 列的真实值是「华东/华南/华北」，它写 where 条件时就不会瞎编英文了。代价是每条采样 SQL 都是一次 DISTINCT 查询，大表上很慢，所以只对字符型和枚举列做，每列取 12 个值封顶，遇到慢查询直接放弃这一列。

说白了，Schema 召回干的事跟人写 SQL 之前做的事一样：先想清楚要查哪几张表，再打开表结构看看字段。

### 第二层：生成，要 JSON 不要裸 SQL

让它直接吐 SQL，你只能拿到一段字符串。让它吐 JSON，你能同时拿到三样东西：

- sql：真正的查询语句
- tables：它认为用到了哪些表，方便你对照校验
- assumption：它对业务口径的假设，比如「上个月按自然月计算，未排除退款订单」

assumption 这个字段价值极高。模型对口径的猜测一旦显式写出来，业务同事扫一眼就能发现「不对，退款要扣掉」。裸 SQL 里这个错误是隐形的。

温度调到 0。SQL 生成不需要创造力，需要稳定性。

### 第三层：静态校验，用语法树而不是关键词黑名单

很多人第一反应是写正则：SQL 里出现 delete、drop、truncate 就拒绝。这条路走不通，因为绕过方式太多了：

- 注释拼接：/*x*/delete from orders
- 子查询藏写操作
- union select ... into outfile 直接把数据写到服务器文件
- 大小写混写、加反引号、加多余空格

真正可靠的做法是把 SQL 解析成抽象语法树（AST），判断语句类型。JSqlParser 这类库能把 SQL 解析成对象，你拿到的不是字符串，而是一个 Select 类型的对象——类型不对就直接拒绝，注释和空格在解析阶段就被吃掉了，绕不过去。

除了类型判断，还要拦几样东西：

- 危险函数：sleep()、benchmark() 可以用来拖垮数据库；load_file()、into outfile 可以读服务器文件。这些词在合法业务查询里根本不会出现，直接拉黑。
- 系统库：information_schema、mysql、performance_schema 一律不许碰。
- 多条语句：SQL 里出现分号就拒绝。宁可误杀，也不放行。
- 强制行数：不管模型写没写 LIMIT，都在外面套一层 select * from (原SQL) t limit 200。为什么不改 AST 加 LIMIT？因为改 AST 要处理 UNION、子查询、CTE 各种情况，套一层子查询所有数据库都认，简单可靠。

### 第四层：执行与反馈，把报错当输入

SQL 执行失败时，数据库返回的报错信息其实是最好的提示词。Unknown column 'order_no' in 'field list' 这句话直接回灌给模型，它下一轮基本能改对。

要注意两点。一是重试次数必须封顶，两到三轮就够了，再不收敛说明 schema 召回就错了，继续重试只是烧钱。二是执行必须带三道保险：只读连接、查询超时（setQueryTimeout）、最大返回行数（setMaxRows）。这三样是数据库层面的硬约束，模型再聪明也绕不过。

最后一步，把结果翻译成人话。这里有个坑：别把两百行 JSON 全丢给模型，它会被淹没，还白烧 token。先在本地截断到 50 行，再让它总结，并且要求它明确说出「结果被截断了」。

## 三、实战：手把手写代码

下面这套代码基于 Spring Boot 4.2.0 + Spring AI 2.1.0，数据库用 MySQL。核心思路：JdbcTemplate 只做查询，ChatClient 只做生成和总结，中间夹一层自己写的 SqlGuard。

### 依赖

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
    <artifactId>text2sql-guard</artifactId>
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
            <groupId>org.springframework.ai</groupId>
            <artifactId>spring-ai-starter-model-openai</artifactId>
            <version>2.1.0</version>
        </dependency>
        <dependency>
            <groupId>com.github.jsqlparser</groupId>
            <artifactId>jsqlparser</artifactId>
            <version>5.4</version>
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
</project>
```

### 配置

```yaml
spring:
  application:
    name: text2sql-guard
  datasource:
    url: jdbc:mysql://127.0.0.1:3306/shop?useSSL=false&serverTimezone=Asia/Shanghai
    username: readonly_bot
    password: change-me
    hikari:
      maximum-pool-size: 4
      read-only: true
  ai:
    openai:
      api-key: ${OPENAI_API_KEY:sk-demo}
      chat:
        options:
          model: gpt-4.1
          temperature: 0
```

注意那个 readonly_bot。**这个账号在数据库里只能有 SELECT 权限**，这是整个方案最后一道墙，也是唯一一道模型绝对绕不过去的墙。代码里的校验会被写漏，账号权限不会。

### 第一段：把表结构读出来，并采样真实值

```java
package com.example.text2sql.schema;

import java.util.List;

public record TableSchema(String name, String comment, List<Column> columns) {

    public record Column(String name, String type, String comment, List<String> samples) {
    }

    public String toCard() {
        StringBuilder sb = new StringBuilder();
        sb.append("表 ").append(name);
        if (comment != null && !comment.isBlank()) {
            sb.append("（").append(comment).append("）");
        }
        sb.append('\n');
        for (Column c : columns) {
            sb.append("  - ").append(c.name()).append(' ').append(c.type());
            if (c.comment() != null && !c.comment().isBlank()) {
                sb.append("，").append(c.comment());
            }
            if (!c.samples().isEmpty()) {
                sb.append("，真实值：").append(String.join("/", c.samples()));
            }
            sb.append('\n');
        }
        return sb.toString();
    }
}
```

这个 record 就是「schema 卡片」，它最终会被拼成一段纯文本塞进 prompt。把注释和真实值都带上，是因为这两样东西才是模型猜不到的部分。

```java
package com.example.text2sql.schema;

import org.springframework.jdbc.core.ConnectionCallback;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

import java.sql.Connection;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;

@Component
public class SchemaCatalog {

    private static final int MAX_SAMPLE_VALUES = 12;
    private static final int MAX_SAMPLED_COLUMNS = 6;

    private final JdbcTemplate jdbc;

    public SchemaCatalog(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    public List<String> tableList() {
        String sql = """
                SELECT table_name AS tname, table_comment AS tcomment
                FROM information_schema.tables
                WHERE table_schema = ? AND table_type = 'BASE TABLE'
                ORDER BY table_name
                """;
        List<Map<String, Object>> rows = jdbc.queryForList(sql, schemaName());
        List<String> result = new ArrayList<>();
        for (Map<String, Object> row : rows) {
            String name = String.valueOf(row.get("tname"));
            Object comment = row.get("tcomment");
            result.add(comment == null || comment.toString().isBlank()
                    ? name
                    : name + " —— " + comment);
        }
        return result;
    }

    public List<TableSchema> load(List<String> tables) {
        List<TableSchema> result = new ArrayList<>();
        for (String table : tables) {
            List<Map<String, Object>> cols = jdbc.queryForList("""
                    SELECT column_name AS cname, data_type AS ctype, column_comment AS ccomment
                    FROM information_schema.columns
                    WHERE table_schema = ? AND table_name = ?
                    ORDER BY ordinal_position
                    """, schemaName(), table);

            List<TableSchema.Column> columns = new ArrayList<>();
            int sampled = 0;
            for (Map<String, Object> c : cols) {
                String name = String.valueOf(c.get("cname"));
                String type = String.valueOf(c.get("ctype")).toLowerCase(Locale.ROOT);
                Object rawComment = c.get("ccomment");
                String comment = rawComment == null ? "" : rawComment.toString();

                List<String> samples = List.of();
                if (sampled < MAX_SAMPLED_COLUMNS && isLowCardinality(type, name)) {
                    samples = sampleValues(table, name);
                    if (!samples.isEmpty()) {
                        sampled++;
                    }
                }
                columns.add(new TableSchema.Column(name, type, comment, samples));
            }
            result.add(new TableSchema(table, tableComment(table), columns));
        }
        return result;
    }

    private String tableComment(String table) {
        List<String> comments = jdbc.queryForList("""
                SELECT table_comment AS tcomment
                FROM information_schema.tables
                WHERE table_schema = ? AND table_name = ?
                """, String.class, schemaName(), table);
        return comments.isEmpty() || comments.get(0) == null ? "" : comments.get(0);
    }

    private boolean isLowCardinality(String type, String name) {
        boolean charType = type.contains("char") || type.equals("enum");
        boolean skip = name.endsWith("_id") || name.contains("uuid") || name.contains("phone");
        return charType && !skip;
    }

    private List<String> sampleValues(String table, String column) {
        if (!table.matches("[A-Za-z0-9_]+") || !column.matches("[A-Za-z0-9_]+")) {
            return List.of();
        }
        String sql = "SELECT DISTINCT `" + column + "` AS v FROM `" + table
                + "` WHERE `" + column + "` IS NOT NULL LIMIT " + MAX_SAMPLE_VALUES;
        try {
            return jdbc.queryForList(sql, String.class).stream()
                    .filter(v -> v != null && !v.isBlank() && v.length() <= 40)
                    .toList();
        } catch (Exception e) {
            return List.of();
        }
    }

    private String schemaName() {
        return jdbc.execute((ConnectionCallback<String>) Connection::getCatalog);
    }
}
```

几个细节值得说：

take 表名和列名做正则白名单再拼 SQL，是因为这里的字符串虽然来自 information_schema，但拼 SQL 的习惯不能破。

采样用 SELECT DISTINCT 而不是随便取几行，因为 DISTINCT 能保证拿到的值覆盖到所有枚举。代价是慢，所以用 try-catch 包住——某张表采样超时，最多是少一个字段的示例值，不能让整个请求挂掉。

_id 结尾的列和手机号这类高基数列跳过，给模型看 12 个订单号毫无意义，还暴露了用户数据。

### 第二段：SQL 护栏

```java
package com.example.text2sql.guard;

import net.sf.jsqlparser.parser.CCJSqlParserUtil;
import net.sf.jsqlparser.statement.Statement;
import net.sf.jsqlparser.statement.select.Select;
import org.springframework.stereotype.Component;

import java.util.List;
import java.util.Locale;

@Component
public class SqlGuard {

    private static final int MAX_LENGTH = 4000;

    private static final List<String> BANNED_FRAGMENTS = List.of(
            "into outfile",
            "into dumpfile",
            "load_file(",
            "sleep(",
            "benchmark(",
            "information_schema",
            "performance_schema",
            "mysql."
    );

    public String normalize(String raw) {
        if (raw == null) {
            return "";
        }
        String text = raw.strip();
        int fence = text.indexOf("```");
        if (fence >= 0) {
            int start = text.indexOf('\n', fence);
            int end = text.indexOf("```", start + 1);
            if (start > 0 && end > start) {
                text = text.substring(start + 1, end);
            }
        }
        text = text.strip();
        while (text.endsWith(";")) {
            text = text.substring(0, text.length() - 1).strip();
        }
        return text;
    }

    public void check(String sql) {
        if (sql.isBlank()) {
            throw new IllegalArgumentException("SQL 为空");
        }
        if (sql.length() > MAX_LENGTH) {
            throw new IllegalArgumentException("SQL 过长");
        }
        if (sql.contains(";")) {
            throw new IllegalArgumentException("不允许多条语句");
        }
        String lower = sql.toLowerCase(Locale.ROOT);
        for (String banned : BANNED_FRAGMENTS) {
            if (lower.contains(banned)) {
                throw new IllegalArgumentException("包含被禁止的写法：" + banned);
            }
        }
        Statement statement;
        try {
            statement = CCJSqlParserUtil.parse(sql);
        } catch (Exception e) {
            throw new IllegalArgumentException("SQL 解析失败：" + e.getMessage());
        }
        if (!(statement instanceof Select)) {
            throw new IllegalArgumentException("只允许 SELECT 查询");
        }
    }

    public String wrapWithLimit(String sql, int maxRows) {
        return "SELECT * FROM (" + sql + ") AS guarded_result LIMIT " + maxRows;
    }
}
```

normalize 那段看着琐碎，其实是必需的。模型输出 SQL 时特别喜欢裹一层 Markdown 代码块，你直接拿去解析就是语法错误。先把围栏剥掉、把结尾分号去掉，后面才判断得干净。

check 里的顺序也有讲究：先做便宜的长度和分号检查，再做关键词扫描，最后才解析 AST。解析最贵，能提前拦掉的就别浪费 CPU。

wrapWithLimit 直接套子查询，不碰 AST。这么做的好处是方言无关——MySQL、PostgreSQL、达梦都认这个写法。坏处是原来带 ORDER BY 的 SQL 语义不变，但如果原 SQL 有 LIMIT 10，外层再套 LIMIT 200 也没问题，内层先截断，外层只是保险。

### 第三段：只读执行

```java
package com.example.text2sql.service;

import com.example.text2sql.guard.SqlGuard;
import org.springframework.jdbc.core.ConnectionCallback;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;

import java.sql.ResultSet;
import java.sql.ResultSetMetaData;
import java.sql.Statement;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

@Service
public class SqlQueryService {

    private final JdbcTemplate jdbc;
    private final SqlGuard guard;

    public SqlQueryService(JdbcTemplate jdbc, SqlGuard guard) {
        this.jdbc = jdbc;
        this.guard = guard;
    }

    public QueryResult run(String sql, int maxRows, int timeoutSeconds) {
        String safeSql = guard.wrapWithLimit(sql, maxRows);
        return jdbc.execute((ConnectionCallback<QueryResult>) con -> {
            boolean previous = con.isReadOnly();
            con.setReadOnly(true);
            try (Statement st = con.createStatement()) {
                st.setQueryTimeout(timeoutSeconds);
                st.setMaxRows(maxRows + 1);
                try (ResultSet rs = st.executeQuery(safeSql)) {
                    ResultSetMetaData md = rs.getMetaData();
                    int count = md.getColumnCount();
                    List<String> columns = new ArrayList<>();
                    for (int i = 1; i <= count; i++) {
                        columns.add(md.getColumnLabel(i));
                    }
                    List<Map<String, Object>> rows = new ArrayList<>();
                    while (rs.next() && rows.size() < maxRows) {
                        Map<String, Object> row = new LinkedHashMap<>();
                        for (int i = 1; i <= count; i++) {
                            row.put(columns.get(i - 1), rs.getObject(i));
                        }
                        rows.add(row);
                    }
                    boolean truncated = rows.size() == maxRows;
                    return new QueryResult(columns, rows, truncated);
                }
            } finally {
                con.setReadOnly(previous);
            }
        });
    }

    public record QueryResult(List<String> columns, List<Map<String, Object>> rows, boolean truncated) {
    }
}
```

setMaxRows 设成 maxRows + 1，是为了判断「到底有没有被截断」。如果正好取满 maxRows + 1 行，说明真实结果更多，这时候 truncated 是 true，总结的时候必须告诉用户「只统计了前 200 行」。

con.setReadOnly(true) 在 MySQL 上会把这个连接设成只读事务，任何写操作直接报错。它挡不住 DROP TABLE 这种 DDL？在只读账号下也挡得住——因为账号本来就没权限。两层保险不冲突。

### 第四段：串起来

```java
package com.example.text2sql.service;

import com.example.text2sql.guard.SqlGuard;
import com.example.text2sql.schema.SchemaCatalog;
import com.example.text2sql.schema.TableSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.ai.chat.client.ChatClient;
import org.springframework.stereotype.Service;

import java.util.List;
import java.util.Map;

@Service
public class TextToSqlService {

    private final ChatClient chat;
    private final SchemaCatalog catalog;
    private final SqlGuard guard;
    private final SqlQueryService queryService;
    private final ObjectMapper json;

    public TextToSqlService(ChatClient.Builder builder,
                            SchemaCatalog catalog,
                            SqlGuard guard,
                            SqlQueryService queryService,
                            ObjectMapper json) {
        this.chat = builder.build();
        this.catalog = catalog;
        this.guard = guard;
        this.queryService = queryService;
        this.json = json;
    }

    public Answer ask(String question) {
        List<String> picked = pickTables(question);
        String card = buildCard(picked);

        String lastError = null;
        for (int attempt = 0; attempt < 3; attempt++) {
            SqlDraft draft = generate(question, card, lastError);
            String candidate = guard.normalize(draft.sql());
            try {
                guard.check(candidate);
            } catch (IllegalArgumentException e) {
                lastError = "SQL 未通过校验：" + e.getMessage();
                continue;
            }
            try {
                SqlQueryService.QueryResult result = queryService.run(candidate, 200, 10);
                String summary = summarize(question, candidate, result);
                return new Answer(candidate, draft.assumption(), summary,
                        result.rows(), result.truncated());
            } catch (Exception e) {
                lastError = "数据库执行报错：" + e.getMessage();
            }
        }
        throw new IllegalStateException("三次都没能生成可执行的 SQL，最后错误：" + lastError);
    }

    private List<String> pickTables(String question) {
        String tableList = String.join("\n", catalog.tableList());
        TablePick pick = chat.prompt()
                .system("""
                        你是数据库检索助手。根据用户问题，从候选表里挑出回答所需的表，最多 6 张。
                        只返回真实存在的表名，不要编造。如果问题和数据库无关，返回空列表。
                        """)
                .user(u -> u.text("""
                        候选表：
                        {tables}

                        用户问题：{question}
                        """)
                        .param("tables", tableList)
                        .param("question", question))
                .call()
                .entity(TablePick.class);
        return pick == null || pick.tables() == null ? List.of() : pick.tables();
    }

    private String buildCard(List<String> tables) {
        if (tables.isEmpty()) {
            return "（没有找到相关表）";
        }
        StringBuilder sb = new StringBuilder();
        for (TableSchema table : catalog.load(tables)) {
            sb.append(table.toCard()).append('\n');
        }
        return sb.toString();
    }

    private SqlDraft generate(String question, String card, String lastError) {
        String hint = lastError == null
                ? ""
                : "上一次尝试失败，原因：" + lastError + "\n请修正后重新生成。";
        SqlDraft draft = chat.prompt()
                .system("""
                        你是 MySQL 数据分析师。只写 SELECT 查询，禁止任何写操作。
                        只能使用给出的字段，不要猜不存在的列名。
                        时间范围不明确时按最近 30 天处理，并在 assumption 里写明。
                        需要排序时明确写出 ORDER BY，结果最多 200 行。
                        """)
                .user(u -> u.text("""
                        可用表结构：
                        {schema}

                        用户问题：{question}
                        {hint}
                        """)
                        .param("schema", card)
                        .param("question", question)
                        .param("hint", hint))
                .call()
                .entity(SqlDraft.class);
        if (draft == null || draft.sql() == null || draft.sql().isBlank()) {
            throw new IllegalStateException("模型没有返回 SQL");
        }
        return draft;
    }

    private String summarize(String question, String sql, SqlQueryService.QueryResult result) {
        String rowsJson;
        try {
            rowsJson = json.writeValueAsString(result.rows().stream().limit(50).toList());
        } catch (Exception e) {
            rowsJson = "[]";
        }
        return chat.prompt()
                .system("""
                        你是数据分析师。根据查询结果用中文回答用户问题。
                        必须引用具体数字，不要说「大约」「可能」。
                        结果被截断时明确说明「只统计了部分数据」。
                        结果为空时直接说没查到，不要猜测原因。
                        """)
                .user(u -> u.text("""
                        问题：{question}
                        执行的 SQL：{sql}
                        查询结果（最多 50 行）：{rows}
                        是否被截断：{truncated}
                        """)
                        .param("question", question)
                        .param("sql", sql)
                        .param("rows", rowsJson)
                        .param("truncated", String.valueOf(result.truncated())))
                .call()
                .content();
    }

    public record TablePick(List<String> tables) {
    }

    public record SqlDraft(String sql, List<String> tables, String assumption) {
    }

    public record Answer(String sql, String assumption, String summary,
                         List<Map<String, Object>> rows, boolean truncated) {
    }
}
```

主流程就是一个 for 循环，最多三轮。每一轮都做三件事：生成、校验、执行。校验失败或执行失败，就把错误原文塞进下一轮的 hint 里。三轮还不成，抛异常让上层接口返回「这个问题暂时查不了」，别再往下烧钱。

### 第五段：一个接口

```java
package com.example.text2sql.web;

import com.example.text2sql.service.TextToSqlService;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/api/sql")
public class TextToSqlController {

    private final TextToSqlService service;

    public TextToSqlController(TextToSqlService service) {
        this.service = service;
    }

    @PostMapping("/ask")
    public TextToSqlService.Answer ask(@RequestBody AskRequest request) {
        return service.ask(request.question());
    }

    public record AskRequest(String question) {
    }
}
```

跑起来之后：

```bash
curl -s http://localhost:8080/api/sql/ask \
  -H 'Content-Type: application/json' \
  -d '{"question":"上个月华东区退货最多的十个商品是什么"}'
```

返回的 JSON 里同时有 sql、assumption、summary 和原始 rows。前端可以把 sql 折叠起来给专业用户看，把 summary 直接展示给业务同事，把 assumption 用醒目的样式标出来提醒「这是模型的理解」。

## 四、踩坑经验和最佳实践

**只读账号是第一优先级，不是可选项。** 你写的校验代码迟早会有漏洞，可能是某个新加的关键词没覆盖，可能是解析库对某个方言支持不好。只有数据库权限是硬的。给 AI 单独建一个账号，只授 SELECT，只授需要的库和表，密码单独管理。

**别用 @Transactional 包 AI 查询。** 一次对话要调用三四次模型，再加上采样和执行，全包在一个事务里等于把连接占住几十秒。连接池四个连接，三个用户同时问就卡死了。每次执行单独拿连接，执行完立刻归还。

**采样不要让大表全表扫。** SELECT DISTINCT 在千万级表上是灾难。要么判断表行数超过阈值就跳过采样，要么只对已有索引的低基数列采样。我一般直接配一个表行数上限，超过就不采。

**模型爱加 Markdown 围栏，也爱加解释。** 「这是你的 SQL：」后面跟一段代码块，是它最爱的输出格式。structured output 能解决大部分，但兜底的 normalize 不能去掉。

**结果集要聚合再给模型。** 200 行明细丢进去，模型只会挑几行念出来，还可能念错。正确做法是让 SQL 自己 GROUP BY 聚合好，或者本地先算总数、均值，再给模型一份摘要。

**多租户和数据权限必须在服务端拼，不能靠 prompt。** 「只查当前用户的数据」写在 system prompt 里，模型十次有九次照做，剩下那次就是数据泄露。租户 ID 要作为参数强制注入到 SQL 的 where 条件里，或者用数据库的行级权限。

**top-N 类问题要显式要求 ORDER BY。** 「最多的十个商品」如果不写 ORDER BY，模型可能给你任意十行。在 system prompt 里写死这条规则，比事后纠正便宜得多。

**assumption 一定要展示给用户。** 这是整套方案里最便宜的错误发现机制。模型说「按自然月计算，包含退款」，业务同事一眼就知道要改。你把它藏在日志里，错了也没人知道。

## 五、性能对比和技术选型

先把几种方案摆在一起看：

| 方案 | 上手成本 | 准确率控制 | 安全边界 | 适合场景 |
| --- | --- | --- | --- | --- |
| 纯 prompt + 全量 DDL | 半天 | 差，表多就崩 | 无 | 演示、单表小库 |
| 本文方案（手写管线） | 三到五天 | 好，每层可控 | 强，可审计 | 内部 BI、运营后台 |
| 现成组件（如 LangChain4j 的 SqlDatabaseContentRetriever） | 一天 | 中，schema 处理能力有限 | 依赖组件实现 | 快速验证、表不多的库 |
| 云厂商 NL2SQL 服务 | 一小时 | 中高，但不可调 | 依赖厂商 | 标准表结构、不想自己维护 |
| 微调专用模型 | 两周起 | 高，但需要标注数据 | 取决于自建 | 单领域、查询量极大 |

实测下来，本文这套管线在 120 张表、带注释的库上，首次生成准确率大概七成，走完三轮修复后能到九成左右。剩下的失败基本是业务口径问题，不是 SQL 问题——这类错误模型救不了，只能靠 assumption 暴露出来让人确认。

值得说一句 LangChain4j 那条路。它生态里确实有现成的 SQL 检索组件，能做 schema 抽取和查询生成，但值域采样、方言适配、重试策略这些细节仍然要你自己补。如果你的库表少（二十张以内）、字段命名规范，用现成组件一天能跑通；表一多、字段一乱，手写管线反而更快。

云厂商的 NL2SQL 服务省事，但有两个硬伤：一是 schema 变动后同步有延迟，二是出了问题你没法调。用在对外产品里要慎重。

成本上算一笔账：一次问答大概 3 到 4 次模型调用，schema 卡片两千 token，全流程五六千 token。按现在主流模型的价格，一次问答几分钱。比人工写 SQL 便宜，但比缓存贵——高频重复问题记得在前面加一层语义缓存。

## 六、总结

Text-to-SQL 的难点从来不是「让模型会写 SQL」。模型早就会了。

真正的难点是让它在你的库里、按你的口径、安全地写。这需要一条工程管线，而不是一句更好的 prompt：

- Schema 召回决定它看得见什么，值域采样决定它猜不猜得对取值
- 结构化输出让它的假设变得可见，这是最便宜的质量检查
- AST 校验挡住危险语句，这是唯一挡得住注释绕过的办法
- 只读账号 + 超时 + 行数上限，这三样是数据库层面的硬墙
- 报错回灌重试两三轮，把数据库当成最好的纠错老师

四道关卡各挡一类失败。少任何一道，你都得靠人肉 review 兜底——而人肉 review 一定会在某天下午走神。

先把只读账号建了，再把 SqlGuard 写上，这两个小时能省掉后面所有的半夜告警。

## 参考资料

- [Spring AI ChatClient 官方文档](https://docs.spring.io/spring-ai/reference/api/chatclient.html)
- [Spring AI 结构化输出转换器文档](https://docs.spring.io/spring-ai/reference/api/structured-output-converter.html)

文 / 会编程的吕洞宾

