---
title: MCP Server 实战：Java 把老接口交给大模型
date: 2026-12-11 15:47:11
tags: ["AI", "MCP", "Spring AI", "Java"]
categories: ai
---

# MCP Server 实战：Java 把老接口交给大模型

> 公司有几十个跑了两年的 Spring Boot 接口：查订单、退款、查物流。产品想让大模型直接办这些事。你把每个接口改写成 function calling 的 JSON，接进自家 Agent，跑通了。第二周运营要用 IDE 里的助手，第三周客服换了个客户端，同一份描述你抄了三遍。这篇文章讲怎么把老接口包成 MCP Server，一次暴露，所有支持 MCP 的客户端直接复用，代码能照着跑。

## 一、MCP Server 的本质是一份可发现的能力清单

MCP Server 干的活，是让模型一侧能自动发现"这台机器上有哪些能力、怎么调、参数长什么样"。它不是又一个 RPC 框架，也不是服务端跑了个大模型。

先把三个角色摆清楚：

- **Host**：宿主程序。IDE、桌面 AI 客户端、你自己的 Agent 应用，都属于这一类。
- **Client**：Host 内部负责讲协议的那一层。一个 Host 可以同时连好几个 Server，每个连接一个 Client。
- **Server**：暴露能力的一方。你要写的就是它。

Server 能暴露三类东西。**tools** 是能动手的函数，模型可以调用；**resources** 是只读数据，模型按 URI 来取；**prompts** 是预置的提示词模板，通常给用户点选用。日常用得最多的是 tools，这篇也主要讲它。

没有 MCP 的时候，集成的数量是这样长的：N 个客户端 × M 个业务系统。每个客户端都要单独接一遍你每个系统的接口，工作量和 N 成正比。有了 MCP，你只写一次 Server，客户端按协议自动发现，M 这一维固定下来。

MCP 和 function calling 不是替代关系，它们管的地方不一样。function calling 是"模型厂商 + 你的应用"之间的约定，工具定义写在你应用代码里，换一个客户端就要重新搬一遍。MCP 把工具定义搬到服务端，客户端启动时去拉清单。清单是同一份，谁来拉都一样。

那为什么不干脆给模型一个 HTTP 接口地址？因为模型看不懂你的接口。它要知道每个参数的类型、必填还是可选、这个工具会不会改数据、出错时该不该重试。这些信息没有任何一个 REST 接口天然带。MCP 把它们标准化成了 JSON Schema 加几个 hints。

有一种情况不必上 MCP：你只有一个客户端，工具就三五个，改起来不心疼。这种时候直接写 function calling 更省事，少一层进程、少一层协议。

## 二、一次 tools/call 背后发生了什么

一次工具调用是"握手一次、列清单一次、按需调用多次"的会话，不是无状态的一发一收。

先纠正一个常见误解：**MCP Server 里没有大模型**。模型在 Host 那边推理，Server 只是被动接受调用、执行 Java 方法、把结果返回。所以你不需要在 Server 里配任何 API Key、任何模型地址。

一次完整交互大概长这样：

```
Client                          Server
  |-- initialize ------------->  |   协商版本和能力
  |<-- capabilities, serverInfo |
  |-- notifications/initialized >|   通知，不需要回复
  |-- tools/list -------------->  |   要能力清单
  |<-- name, description, schema |
  |-- tools/call -------------->  |   真正调用
  |<-- content, isError -------- |
```

**initialize** 这一步是协商，不是硬编码。客户端报自己支持的协议版本和 capabilities，服务端回自己能提供的 capabilities（tools / resources / prompts）。双方取交集，谈不拢就断开。这一步之后，客户端才知道该不该去问 resources/list。

**tools/list** 返回的每一条包含四样东西：工具名、描述、inputSchema（标准 JSON Schema）、annotations（给客户端的提示）。annotations 里最重要的三个是 readOnlyHint、destructiveHint、idempotentHint。它们决定客户端要不要弹确认框、能不能缓存结果、重试安不安全。

**tools/call** 的 arguments 是一个对象，返回值是 content 数组加一个 isError 布尔值。isError 为 true 时，模型看到的是"这次调用失败 + 原因"，它可以自己换个参数重试。

传输层用 Streamable HTTP。规则有几条容易踩：

- 端点是 `POST /mcp`，默认路径，可以用配置改。
- 请求头 `Accept` 必须同时接受 `application/json` 和 `text/event-stream`。响应可能是普通 JSON，也可能是一条 SSE 流，服务端自己决定。
- 握手响应会带一个 `Mcp-Session-Id` 头，后面的请求都要带上它，否则服务端当成新会话。
- `GET /mcp` 用来让服务端主动往下推消息，长任务的通知就走这条路。

注解是怎么变成 schema 的？启动时框架扫描所有带 `@McpTool` 的 bean，反射读方法签名：参数类型映射成 JSON Schema 的类型，`@McpToolParam` 的 description 填进字段说明，方法名或注解里的 name 当工具名。参数名来自字节码里的局部变量表，所以编译时必须带 `-parameters`，否则 schema 里全是 arg0、arg1，模型只能瞎猜。

错误处理有个反直觉的设计，值得单独记一笔：

- 抛 **RuntimeException** → 转成 `isError=true` 的结果回给模型，模型能看到错误信息并自救。
- 抛**受检异常**（或 Error）→ 整个调用直接失败，模型什么都看不到。

想让模型自己处理"订单不存在""金额超限"，就抛 RuntimeException。想让这类错误彻底不出现在模型视野里，就声明受检异常。

## 三、实战：把订单接口变成 MCP 工具

下面这套代码是一个能独立启动的订单服务，四个工具、一个资源、一道鉴权。跑起来之后，任何支持 Streamable HTTP 的 MCP 客户端都能连。

### 3.1 依赖和配置

只需要一个 starter。它把 Web 容器、MCP 协议实现、注解扫描全带进来了。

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
    <artifactId>order-mcp-server</artifactId>
    <version>1.0.0</version>

    <properties>
        <java.version>21</java.version>
        <spring-ai.version>2.1.0</spring-ai.version>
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
            <groupId>org.springframework.ai</groupId>
            <artifactId>spring-ai-starter-mcp-server-webmvc</artifactId>
            <version>2.1.0</version>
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

`@McpTool` 的方法参数名要靠 `-parameters` 保留。Spring Boot 的 parent 已经帮你开了这个编译参数，如果你自己改过 maven-compiler-plugin，检查一下别把它关掉。

配置文件里要显式指定协议。WebMVC 的 starter 默认不是 Streamable HTTP，得自己说清楚，同时指定同步服务器类型——注解扫描只注册同步方法。

```yaml
server:
  port: 8081

spring:
  application:
    name: order-mcp-server
  ai:
    mcp:
      server:
        name: order-mcp-server
        version: 1.0.0
        protocol: STREAMABLE
        type: SYNC
        request-timeout: 20s
        capabilities:
          tool: true
          resource: true
          prompt: false
          completion: false
```

启动类没什么特别的：

```java
package com.example.ordermcp;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class OrderMcpServerApplication {

    public static void main(String[] args) {
        SpringApplication.run(OrderMcpServerApplication.class, args);
    }
}
```

### 3.2 领域对象：先让数据能进能出

工具返回的东西会被序列化成 JSON 塞进模型上下文，所以字段要克制。订单实体里那些内部字段（风控标记、渠道编码）不要出现在返回类型里。

```java
package com.example.ordermcp.domain;

import java.math.BigDecimal;
import java.time.Instant;

public class Order {

    private final String orderId;
    private final String customerId;
    private final String status;
    private final BigDecimal amount;
    private final BigDecimal refundedAmount;
    private final Instant createdAt;

    public Order(String orderId, String customerId, String status,
                 BigDecimal amount, BigDecimal refundedAmount, Instant createdAt) {
        this.orderId = orderId;
        this.customerId = customerId;
        this.status = status;
        this.amount = amount;
        this.refundedAmount = refundedAmount;
        this.createdAt = createdAt;
    }

    public String getOrderId() { return orderId; }

    public String getCustomerId() { return customerId; }

    public String getStatus() { return status; }

    public BigDecimal getAmount() { return amount; }

    public BigDecimal getRefundedAmount() { return refundedAmount; }

    public Instant getCreatedAt() { return createdAt; }

    public Order withRefund(BigDecimal extra) {
        BigDecimal total = refundedAmount.add(extra);
        String nextStatus = total.compareTo(amount) >= 0 ? "REFUNDED" : status;
        return new Order(orderId, customerId, nextStatus, amount, total, createdAt);
    }
}
```

对外的视图单独用一个 record，这就是模型实际看到的结构：

```java
package com.example.ordermcp.domain;

import java.math.BigDecimal;

public record OrderView(String orderId,
                        String customerId,
                        String status,
                        BigDecimal amount,
                        BigDecimal refundedAmount,
                        String createdAt) {
}
```

服务层用内存 Map 顶替真实的数据访问，这样示例不依赖数据库也能跑。真实项目里换成你的 Repository 就行，方法签名不用动。

```java
package com.example.ordermcp.domain;

import org.springframework.stereotype.Service;

import java.math.BigDecimal;
import java.time.Instant;
import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.ConcurrentHashMap;

@Service
public class OrderService {

    private final Map<String, Order> orders = new ConcurrentHashMap<>();

    public OrderService() {
        Instant now = Instant.now();
        put(new Order("ORD-1001", "C-01", "PAID", new BigDecimal("128.00"), BigDecimal.ZERO, now.minusSeconds(3600)));
        put(new Order("ORD-1002", "C-01", "PAID", new BigDecimal("59.90"), BigDecimal.ZERO, now.minusSeconds(7200)));
        put(new Order("ORD-1003", "C-02", "CREATED", new BigDecimal("899.00"), BigDecimal.ZERO, now.minusSeconds(300)));
    }

    private void put(Order order) {
        orders.put(order.getOrderId(), order);
    }

    public Optional<OrderView> find(String orderId) {
        return Optional.ofNullable(orders.get(orderId)).map(this::toView);
    }

    public List<OrderView> search(String customerId, String status, int limit) {
        int size = Math.max(1, Math.min(limit, 20));
        return orders.values().stream()
                .filter(o -> customerId == null || customerId.isBlank() || o.getCustomerId().equals(customerId))
                .filter(o -> status == null || status.isBlank() || o.getStatus().equalsIgnoreCase(status))
                .sorted(Comparator.comparing(Order::getCreatedAt).reversed())
                .limit(size)
                .map(this::toView)
                .toList();
    }

    public String refund(String orderId, BigDecimal amount, String reason) {
        orders.compute(orderId, (id, current) -> {
            if (current == null) {
                throw new IllegalArgumentException("订单不存在: " + orderId);
            }
            if (!"PAID".equals(current.getStatus())) {
                throw new IllegalStateException("只有已支付订单能退款，当前状态: " + current.getStatus());
            }
            BigDecimal left = current.getAmount().subtract(current.getRefundedAmount());
            if (amount.signum() <= 0 || amount.compareTo(left) > 0) {
                throw new IllegalArgumentException("退款金额必须在 0 到 " + left + " 元之间");
            }
            return current.withRefund(amount);
        });
        return "已为订单 " + orderId + " 退款 " + amount + " 元，原因: " + reason;
    }

    public String syncLogistics(String orderId) {
        if (!orders.containsKey(orderId)) {
            throw new IllegalArgumentException("订单不存在: " + orderId);
        }
        try {
            Thread.sleep(1200);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
        return "订单 " + orderId + " 最新轨迹：已到达杭州转运中心，等待派送";
    }

    private OrderView toView(Order order) {
        return new OrderView(order.getOrderId(), order.getCustomerId(), order.getStatus(),
                order.getAmount(), order.getRefundedAmount(), order.getCreatedAt().toString());
    }
}
```

### 3.3 工具类：描述写得好不好，决定模型选得对不对

工具定义的关键不在代码，在 description。模型只看得到这几十个字，它靠这些字判断该不该调你。

```java
package com.example.ordermcp.tool;

import com.example.ordermcp.domain.OrderService;
import com.example.ordermcp.domain.OrderView;
import org.springframework.ai.mcp.annotation.McpTool;
import org.springframework.ai.mcp.annotation.McpToolParam;
import org.springframework.ai.mcp.annotation.context.McpSyncRequestContext;
import org.springframework.stereotype.Component;

import java.math.BigDecimal;
import java.util.List;

@Component
public class OrderTools {

    private final OrderService orderService;

    public OrderTools(OrderService orderService) {
        this.orderService = orderService;
    }

    @McpTool(name = "query_order",
            description = "按订单号查询单个订单的状态、金额和下单时间。只读，不会修改任何数据。"
                    + "用户问某个订单现在怎么样、到账没有、退了多少钱时用它。"
                    + "如果用户给的是一段时间或一个客户，改用 search_orders。",
            title = "查询订单",
            generateOutputSchema = true,
            annotations = @McpTool.McpAnnotations(readOnlyHint = true,
                    destructiveHint = false,
                    idempotentHint = true,
                    openWorldHint = false))
    public OrderView queryOrder(
            @McpToolParam(description = "订单号，形如 ORD-1001", required = true) String orderId) {
        return orderService.find(orderId)
                .orElseThrow(() -> new IllegalArgumentException("订单不存在: " + orderId));
    }

    @McpTool(name = "search_orders",
            description = "按客户号或订单状态查一批订单，最多返回 20 条，按下单时间倒序。"
                    + "只读。用户说‘这个客户最近买了什么’‘有哪些订单还没付款’时用它。",
            annotations = @McpTool.McpAnnotations(readOnlyHint = true,
                    destructiveHint = false,
                    idempotentHint = true,
                    openWorldHint = false))
    public List<OrderView> searchOrders(
            @McpToolParam(description = "客户号，形如 C-01；不填表示不限客户", required = false) String customerId,
            @McpToolParam(description = "订单状态，可选 CREATED、PAID、REFUNDED；不填表示全部", required = false) String status,
            @McpToolParam(description = "最多返回几条，默认 10，上限 20", required = false) Integer limit) {
        int size = limit == null ? 10 : limit;
        return orderService.search(customerId, status, size);
    }

    @McpTool(name = "create_refund",
            description = "对已支付的订单发起退款，会真实改动资金。"
                    + "调用前必须先跟用户确认订单号和金额，用户没明确同意就不要调。",
            annotations = @McpTool.McpAnnotations(readOnlyHint = false,
                    destructiveHint = true,
                    idempotentHint = false,
                    openWorldHint = false))
    public String createRefund(
            @McpToolParam(description = "订单号", required = true) String orderId,
            @McpToolParam(description = "退款金额，单位元，不能超过订单剩余可退金额", required = true) BigDecimal amount,
            @McpToolParam(description = "退款原因，会写进审计日志", required = true) String reason) {
        return orderService.refund(orderId, amount, reason);
    }

    @McpTool(name = "sync_logistics",
            description = "从物流商拉取订单的最新轨迹，需要一到两秒。"
                    + "用户问‘货到哪了’时用它，问订单金额用 query_order。",
            annotations = @McpTool.McpAnnotations(readOnlyHint = true,
                    destructiveHint = false,
                    idempotentHint = true,
                    openWorldHint = true))
    public String syncLogistics(
            McpSyncRequestContext context,
            @McpToolParam(description = "订单号", required = true) String orderId) {
        context.info("开始同步订单 " + orderId + " 的物流轨迹");
        context.progress(p -> p.progress(0.1).total(1.0).message("正在连接物流商"));
        String result = orderService.syncLogistics(orderId);
        context.progress(p -> p.progress(1.0).total(1.0).message("同步完成"));
        return result;
    }
}
```

几个细节值得说：

`McpSyncRequestContext` 这个参数不是工具的业务入参，框架会自己注进去，不会出现在 schema 里。它给你三件事：写日志、报进度、ping 客户端。长任务不报进度，客户端那边看起来就是卡死。

`generateOutputSchema = true` 会为返回类型生成输出 schema。返回 record 或 POJO 时打开它，模型对结果结构的预期更准。

`readOnlyHint` 和 `destructiveHint` 不是装饰。客户端拿这两个标记决定要不要弹"确认执行"的框。退款这种操作标了 destructiveHint，正经客户端都会拦一道。

退款方法里抛的都是 RuntimeException，所以"订单不存在""金额超限"会作为错误结果回到模型手里，它能跟用户解释清楚。

### 3.4 资源：让模型按需取整份单据

工具是"模型主动调"，资源是"客户端按 URI 取"。订单详情这种结构固定、可能被多处引用的数据，做成资源更合适。

```java
package com.example.ordermcp.tool;

import com.example.ordermcp.domain.OrderService;
import com.example.ordermcp.domain.OrderView;
import org.springframework.ai.mcp.annotation.McpResource;
import org.springframework.stereotype.Component;

@Component
public class OrderResources {

    private final OrderService orderService;

    public OrderResources(OrderService orderService) {
        this.orderService = orderService;
    }

    @McpResource(uri = "order://{orderId}",
            name = "order-detail",
            title = "订单详情",
            description = "按订单号返回一份订单的完整 JSON，包含金额和退款进度。",
            mimeType = "application/json")
    public String orderDetail(String orderId) {
        return orderService.find(orderId)
                .map(this::toJson)
                .orElseThrow(() -> new IllegalArgumentException("订单不存在: " + orderId));
    }

    private String toJson(OrderView view) {
        return """
                {"orderId":"%s","customerId":"%s","status":"%s","amount":%s,"refundedAmount":%s,"createdAt":"%s"}
                """.formatted(view.orderId(), view.customerId(), view.status(),
                view.amount(), view.refundedAmount(), view.createdAt());
    }
}
```

URI 模板里的 `{orderId}` 和方法的参数名对上了，框架就会把值填进去。还是那个前提：没开 `-parameters`，这里也绑不上。

### 3.5 鉴权：默认裸奔，必须自己加一道

HTTP 传输的 MCP Server 默认不校验任何身份。文档写得很直白：任何能访问到端口的客户端，都能列出并调用你注册的全部工具。这件事连 localhost 都不能幸免——浏览器里的网页可以跨域打本地端口，还有 DNS rebinding 这种玩法。

最省事的一道门是一个过滤器，校验请求头里的 key：

```java
package com.example.ordermcp.config;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;

@Component
public class ApiKeyFilter extends OncePerRequestFilter {

    private final byte[] expectedKey;

    public ApiKeyFilter(@Value("${mcp.api-key}") String apiKey) {
        this.expectedKey = apiKey.getBytes(StandardCharsets.UTF_8);
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request,
                                    HttpServletResponse response,
                                    FilterChain chain) throws ServletException, IOException {
        if (!request.getRequestURI().startsWith("/mcp")) {
            chain.doFilter(request, response);
            return;
        }
        String provided = request.getHeader("X-Api-Key");
        if (provided == null || !MessageDigest.isEqual(provided.getBytes(StandardCharsets.UTF_8), expectedKey)) {
            response.setStatus(HttpServletResponse.SC_UNAUTHORIZED);
            response.setContentType("application/json;charset=UTF-8");
            response.getWriter().write("{\"error\":\"unauthorized\"}");
            return;
        }
        chain.doFilter(request, response);
    }
}
```

key 从配置读，别写死在代码里：

```yaml
mcp:
  api-key: ${MCP_API_KEY:dev-local-key}
```

`MessageDigest.isEqual` 是常量时间比较，能挡住按响应时间猜 key 的路子。生产环境更推荐用 Spring Security 的 OAuth2 资源服务器，或者前面挂一层网关，把身份直接映射成租户和权限，工具内部再按租户过滤数据。

### 3.6 验证：三条 curl 走完全流程

不用 IDE，也不用装客户端，curl 就能确认服务是不是对的。第一步握手，同时把会话 id 抓出来：

```bash
curl -si -X POST http://localhost:8081/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H 'X-Api-Key: dev-local-key' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"1.0"}}}' \
  | tee /tmp/mcp-init.txt

SID=$(grep -i '^mcp-session-id:' /tmp/mcp-init.txt | tr -d '\r' | awk '{print $2}')
echo "session = $SID"
```

第二步发初始化完成通知，第三步列工具。这两步都要带上会话 id：

```bash
curl -s -X POST http://localhost:8081/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H "Mcp-Session-Id: $SID" \
  -H 'X-Api-Key: dev-local-key' \
  -d '{"jsonrpc":"2.0","method":"notifications/initialized"}'

curl -s -X POST http://localhost:8081/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H "Mcp-Session-Id: $SID" \
  -H 'X-Api-Key: dev-local-key' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
```

最后真的调一次：

```bash
curl -s -X POST http://localhost:8081/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H "Mcp-Session-Id: $SID" \
  -H 'X-Api-Key: dev-local-key' \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"query_order","arguments":{"orderId":"ORD-1001"}}}'
```

响应可能是 SSE 格式，正文在 `data:` 开头的那一行里。看到 `"status":"PAID"` 就说明整条链路通了。退款那类写操作也建议先这么手工验一遍，比在 Agent 里猜为什么没生效快得多。

## 四、踩过的坑

这些是上线前后真实卡过人的点，按遇到的频率排。

**客户端连 /sse 连不上。** SSE 传输已经废弃，现在的规范走 Streamable HTTP，端点是 `POST /mcp`。老教程里的 `/sse` 和 `/mcp/message` 两个端点，在这套配置下都是 404。客户端那边要选"Streamable HTTP"类型，填 URL 而不是填命令。

**工具参数全变成 arg0、arg1。** 原因是编译时丢了 `-parameters`。schema 里参数名是给人（模型）看的，名字一丢，模型只能按顺序猜，传错参数是必然的。查一遍 `mvn help:effective-pom` 里 compiler 插件的配置。

**工具描述只写"查询订单"。** 这是选错工具的头号原因。描述里要写三件事：这个工具干什么、什么时候该用它、什么时候该改用别的。上面 `query_order` 的描述里专门写了"如果用户给的是一段时间或一个客户，改用 search_orders"，就是为了把两个相似工具的边界划清。

**一次返回几百条订单。** 工具返回的内容会整段进模型上下文，几百条订单能直接把上下文塞满，还贵。列表类工具必须分页或限量，字段也要裁。我在 `search_orders` 里把上限写死 20，就是不让模型有机会要更多。

**以为所有异常模型都能看到。** 受检异常不会回传给模型，整个调用直接失败。有人为了"让模型知道失败了"，在方法签名上写了 `throws Exception`，结果模型那边只看到工具调用挂了，什么原因都没有。想让它知道，就抛 RuntimeException。

**写操作没标 destructiveHint。** 客户端不知道该弹确认框，模型说退就退了。这个标记不会阻止调用，但它会让正经客户端在调用前停下来问人。资金、删除、发消息这类操作，一个都别漏。

**长任务把请求拖死。** 同步工具里的耗时操作会占着请求不放，超过 `request-timeout` 就断。能报进度的用 `McpSyncRequestContext` 报进度；真正要跑几分钟的，改成"提交任务返回任务号 + 另一个工具查结果"的两段式，比硬撑着一个长连接稳。

**一个 Server 塞了四十个工具。** 工具越多，模型选错的概率越高，schema 占的上下文也越多。按领域拆：订单一个 Server、库存一个 Server、售后一个 Server。客户端那边按需连，比一个巨无霸好维护。

**端口暴露到公网。** 这套 starter 不带任何认证，注册一个工具就等于对外提供一个接口。上线前先确认它只在内网，再补鉴权和 Origin 校验。

## 五、选型和传输方式

先说结论：客户端多于一个，就值得上 MCP；只有一个，function calling 更省事。

| 方案 | 复用范围 | 接入成本 | 适合场景 |
| --- | --- | --- | --- |
| 直接 function calling | 单个应用 | 最低，写几个函数就行 | 工具少、只服务自家一个 Agent |
| MCP Server | 所有 MCP 客户端 | 一次开发，长期复用 | 多个客户端要共用同一批能力 |
| OpenAPI 插件 | 各家私有的插件体系 | 中等，但每家都要适配 | 已有一份规范 OpenAPI 文档 |

传输方式的选择更简单，多数情况只有一种答案：

| 传输 | 适用场景 | 注意事项 |
| --- | --- | --- |
| STDIO | 本地工具，随客户端进程启动 | 不经过网络，天然没暴露面；不能多客户端共享 |
| Streamable HTTP | 服务化部署，多个客户端连同一台 | 必须自己加鉴权，注意 Origin 校验 |
| Stateless | 无会话、纯函数式工具，走网关横向扩容 | 不能用服务端主动推送，进度通知拿不到 |

我自己的默认选择是 Streamable HTTP + 同步服务器。它部署方式和普通 Web 服务一样，能进容器、能挂网关、能水平扩容，出了问题用 curl 就能定位。只有做"本地文件读写"这类必须贴着用户机器跑的窄工具，才用 STDIO。

## 六、收尾

把老接口变成 MCP 工具，代码量比想象中小：一个 starter、一个 yml、几个 `@McpTool` 方法。真正花时间的是三件事——描述写清楚、返回裁干净、权限补上。

最容易被低估的是描述。工具名和描述是模型唯一的信息来源，写得含糊，再好的实现也调不对。把"什么时候用、什么时候别用"写进去，比多加三个工具更有用。

也别急着一次暴露全部接口。先挑三五个只读的、边界清楚的工具上线，看模型选得准不准，再往外放写操作。退款、发券这种不可逆的动作，等确认链路和审计日志都齐了再说。

写到这里，服务端起一个，客户端连上去，工具清单刷出来那一瞬间还是挺爽的。

## 参考资料

- [Model Context Protocol — Server Concepts](https://modelcontextprotocol.io/docs/learn/server-concepts)
- [MCP Specification — Transports](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports)
- [Spring AI — MCP Server Boot Starter](https://docs.spring.io/spring-ai/reference/api/mcp/mcp-server-boot-starter-docs.html)
- [Spring AI — MCP Server Annotations](https://docs.spring.io/spring-ai/reference/api/mcp/mcp-annotations-server.html)
- [Spring AI — Streamable-HTTP Server](https://docs.spring.io/spring-ai/reference/api/mcp/mcp-streamable-http-server-boot-starter-docs.html)

文 / 会编程的吕洞宾
