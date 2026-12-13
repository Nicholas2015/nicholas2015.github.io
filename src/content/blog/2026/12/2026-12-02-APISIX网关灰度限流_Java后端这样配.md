---
title: APISIX 网关灰度限流，Java 后端这样配
date: 2026-12-02 12:46:52
tags: ["APISIX", "Java", "Spring Boot", "网关"]
categories: java
---

# APISIX 网关灰度限流，Java 后端这样配

> 接口被脚本刷了几十万次，你在每个 Controller 里加拦截器；灰度发版改 Nginx 的 upstream，手一抖全站 502。这两件事其实是一件事：它们都不该由业务代码和运维手改来完成。APISIX 是放在 Spring Boot 前面的一层网关，限流、JWT 鉴权、按比例灰度都在它这里配，改完几秒生效，应用不用重启。下面从原理到落地，把它接进一个真实的 Spring Boot 服务。

## 一、这个问题到底是什么

**APISIX 是一个独立部署的 API 网关，在请求进入 Spring Boot 之前完成鉴权、限流、路由和灰度分流。**

先说没有网关时，这些活都落在谁身上。

限流：每个服务自己写拦截器，或者引 Sentinel 客户端。问题不在难写，在于三件事——每个服务写一遍、阈值改了要发版、四个实例各算各的配额。你配了每秒 10 次，实际放进来 40 次，因为四个实例各放 10 次。这个坑后面还会细说。

灰度：运维登机器改 Nginx 的 upstream，执行 `nginx -s reload`，出问题再改回去。回滚速度快不快，全看有没有人记得备份上一版配置。

鉴权：每个服务都要解析 token、校验签名、查权限。密钥在五个服务的配置文件里各存一份，换一次密钥要改五个地方。

这三件事的共同点是：它们跟业务无关，但每个服务都得有；它们要按流量维度统一管控，却散落在各个进程里。

APISIX 的做法是把这层逻辑拎出来，做成一个独立进程，放在所有服务前面。请求先到 APISIX，它决定放不放、放给谁，再转发给后面的 Spring Boot。业务代码里那些 `HandlerInterceptor`、`@Around` 限流切面，可以整段删掉。

它还有一个实际好处：跟语言无关。你后面挂一个 Java 服务、一个 Python 报表服务、一个老 PHP 系统，网关这一层配置是同一套。Spring Cloud Gateway 做不到这点，它是 Java 进程内的网关，只管得到 Java 服务。

**什么时候别用 APISIX：** 三五个人的小团队、单体应用、没人愿意多维护一个 etcd。这种场景用 Spring Cloud Gateway 更省事，至少不用为网关单独准备一套存储。网关不是越独立越好，多一个组件就多一个半夜会响的告警。

## 二、底层原理到底怎么回事

### 2.1 一条请求在 APISIX 里走哪几步

**APISIX 的数据面是 Nginx，业务逻辑用 Lua 写在 OpenResty 里，插件按 Nginx 的请求阶段依次执行。**

这不是比喻，是字面意思。你启动 APISIX，启动的就是一个 Nginx master 加若干 worker，每个 worker 里嵌了 Lua 运行时。请求进来后的处理顺序，沿用 Nginx 的那套阶段：

- **rewrite 阶段**：改 URI、改请求头。`proxy-rewrite`、部分鉴权插件在这里动手。
- **access 阶段**：决定放不放行、转给谁。限流、JWT 校验、`traffic-split` 灰度都在这里生效。
- **header_filter / body_filter**：改响应头、改响应体。跨域、响应脱敏在这一层。
- **log 阶段**：记日志、上报指标。`prometheus` 插件的计数在这里。

理解这个顺序有用。比如你想让限流在鉴权之前执行，或者反过来，靠的就是插件优先级，而不是配置里写的先后。默认情况下鉴权类插件优先级高于限流类，因为先认人再算配额更合理。

### 2.2 配置改完为什么不用重启

**APISIX 的配置存在 etcd 里，Admin API 只是往 etcd 写数据，worker 通过 watch 感知变化后在内存里重建路由索引。**

链路是这样的：

1. 你 `curl` 一下 Admin API（默认 9180 端口），带上 `X-API-KEY`。
2. Admin API 校验通过，把路由、上游、插件配置写进 etcd 的 `/apisix` 前缀下。
3. 每个 worker 都 watch 着这个前缀。etcd 一有变更，worker 收到通知，重新拉全量配置。
4. worker 在内存里重建两样东西：一棵 radixtree 路由树，一份新的插件配置表。
5. 下一个请求进来，直接用新配置。

整个过程没有 reload，没有 worker 重启，已有连接不受影响。这就是它能做到"改完几秒生效"的原因。

顺便说清楚代价：**etcd 成了必需品**。它不是缓存，是配置的唯一真相。etcd 挂了，存量流量还能跑（worker 内存里有旧配置），但新配置写不进去，扩容出来的新实例也拉不到配置。后面踩坑里会专门讲这个。

### 2.3 路由是怎么匹配上的

**APISIX 默认用 radixtree 前缀树匹配 URI，匹配规则和你直觉里的通配符不完全一样。**

这是最容易翻车的地方之一。`/api/users/*` 里的星号只吃**一段**路径：

- `/api/users/1` → 匹配
- `/api/users/1/orders` → **不匹配**，直接 404

想要匹配多层，得写成 `/api/users/*/*`，或者干脆用 `/api/*` 只匹配一层、多层时再用更宽的模式。这条规则不搞明白，你会对着 404 怀疑人生，而 APISIX 的日志里只会告诉你 `404 Route Not Found`，不会告诉你为什么。

除了 URI，路由还能用 `methods`、`host`、`vars` 收紧条件。`vars` 是 lua-resty-expr 表达式，写请求头、Query、Cookie 的判断，灰度分流就靠它。

多个路由都能匹配时，看 `priority` 字段，数值大的优先。默认是 0，同优先级下按 URI 长度等规则排序。线上如果出现"请求被路由到了另一个服务"，第一件事就是查有没有两条路由都匹配上了。

### 2.4 限流为什么按实例算

**APISIX 的 `limit-req` 用的是漏桶算法，默认计数器存在每个 worker 自己的内存里，所以配额是按实例算的。**

漏桶这个模型很直白：桶底有个洞，水以固定速率漏出去（`rate`，单位是每秒请求数）；桶最多装 `burst` 个请求；桶满了，新来的水直接倒掉——也就是返回 429。

两个参数的含义别搞混：

- `rate` 是**放行速率**，不是总量。
- `burst` 是**允许的突发容量**，不是每秒配额。

`nodelay` 决定突发请求怎么处理。设成 `false`（默认），桶里的请求会排队慢慢放，客户端感受到的是响应变慢；设成 `true`，桶里的请求立刻全部放行，超出的才拒。**接口对延迟敏感就设 true，宁可快速拒绝也别让人干等。**

关键在计数器位置。默认 `policy` 是 `local`，每个 worker 一份计数。你部署 4 个 APISIX 实例，每个实例 4 个 worker，那就是 16 份独立计数，实际能放过的流量是配置值的十几倍。这不是 bug，是本地计数的必然结果。

要全局配额，就把计数放到 Redis：`policy` 设成 `redis`，配上 `redis_host`、`redis_port`、`redis_database`。代价是每个限流判断多一次 Redis 往返，通常还在毫秒级以内，比配额失控划算。

### 2.5 灰度是怎么分流的

**`traffic-split` 插件在 access 阶段根据匹配条件或权重，把请求分给不同的 upstream。**

它支持两种玩法，可以叠加：

- **按条件分流**：`vars` 匹配上（比如请求头 `x-gray: 1`），走指定的 upstream，否则走默认的。
- **按权重分流**：`weighted_upstreams` 里给几个 upstream 配权重，按比例分。

注意官方文档里那句提醒：权重分配是用轮询实现的，比例不会特别精确，尤其是状态被重置之后。你要的是"大概 10% 走新版本"，不是"精确到第 100 个请求"。真要按用户 ID 稳定分流，用 `chash` 一致性哈希，别用权重。

## 三、实战：手把手写代码

下面这套东西能完整跑起来：一套 APISIX（etcd + 网关），一个 Spring Boot 服务起两个版本，然后依次配上限流、JWT 鉴权、灰度分流。

### 3.1 起一套 APISIX

先建目录，两个文件：`docker-compose.yml` 和 `apisix/config.yaml`。

```yaml
# docker-compose.yml
services:
  etcd:
    image: bitnami/etcd:3.5.11
    container_name: apisix-etcd
    environment:
      - ALLOW_NONE_AUTHENTICATION=yes
      - ETCD_ADVERTISE_CLIENT_URLS=http://etcd:2379
      - ETCD_LISTEN_CLIENT_URLS=http://0.0.0.0:2379
    volumes:
      - etcd-data:/bitnami/etcd
    ports:
      - "2379:2379"

  apisix:
    image: apache/apisix:3.21.0-debian
    container_name: apisix
    restart: always
    volumes:
      - ./apisix/config.yaml:/usr/local/apisix/conf/config.yaml:ro
    ports:
      - "9080:9080"   # 业务流量入口
      - "9180:9180"   # Admin API
      - "9091:9091"   # Prometheus 指标
    extra_hosts:
      - "host.docker.internal:host-gateway"
    depends_on:
      - etcd

volumes:
  etcd-data:
```

`extra_hosts` 那行是关键。它让容器里的 `host.docker.internal` 指向宿主机，这样 APISIX 才能访问你在本机跑的 Spring Boot。Linux 上不加这行，容器里解析不了这个域名。

etcd 用的镜像是官方示例里那个。如果你那边拉不下来，换任何一个 etcd 3.5 以上的镜像都行，环境变量保持上面这两条，别自己加认证。

然后是 `apisix/config.yaml`：

```yaml
# apisix/config.yaml
apisix:
  node_listen: 9080
  enable_ipv6: false

deployment:
  role: traditional
  role_traditional:
    config_provider: etcd
  admin:
    admin_key:
      - name: admin
        key: edd1c9f034335f136f87ad84b625c8f1
        role: admin
    allow_admin:
      - 0.0.0.0/0
  etcd:
    host:
      - "http://etcd:2379"
    prefix: /apisix
    timeout: 30

plugin_attr:
  prometheus:
    export_addr:
      ip: 0.0.0.0
      port: 9091
```

`deployment.role: traditional` 表示这是带控制面的完整部署（还有纯数据面的 `data_plane` 模式）。`admin_key` 是 Admin API 的钥匙，**上线前必须换掉**，`allow_admin` 也要收窄到内网网段。这个默认 key 是公开文档里的示例值，谁都能查到。

`plugin_attr.prometheus` 把指标端口对外暴露，不配的话指标只监听 127.0.0.1，容器外抓不到。

起来：

```bash
docker compose up -d
docker compose logs -f apisix
```

看到 worker 正常拉起就够了。验证 Admin API 通不通：

```bash
export ADMIN_KEY=edd1c9f034335f136f87ad84b625c8f1
curl -s http://127.0.0.1:9180/apisix/admin/routes -H "X-API-KEY: $ADMIN_KEY"
```

返回 `{"total":0,"list":[]}` 就对了。

### 3.2 写一个能跑的 Spring Boot 上游

这个服务干两件事：暴露两个接口，把收到的网关信息原样返回，方便你确认流量到底走到了哪个实例、哪个版本、哪个消费者。

完整 `pom.xml`：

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
    <artifactId>gateway-demo</artifactId>
    <version>1.0.0</version>
    <name>gateway-demo</name>
    <description>Spring Boot upstream behind APISIX</description>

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
            <artifactId>spring-boot-starter-actuator</artifactId>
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

Actuator 不是可选项。后面 APISIX 的主动健康检查要打 `/actuator/health`，没这个依赖，实例会被全部判死，你只会看到满屏 503。

启动类：

```java
package com.example.gatewaydemo;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class GatewayDemoApplication {

    public static void main(String[] args) {
        SpringApplication.run(GatewayDemoApplication.class, args);
    }
}
```

控制器：

```java
package com.example.gatewaydemo.web;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.net.InetAddress;
import java.util.LinkedHashMap;
import java.util.Map;

@RestController
@RequestMapping("/api")
public class DemoController {

    @Value("${app.version:v1}")
    private String appVersion;

    @GetMapping("/users/{id}")
    public Map<String, Object> user(@PathVariable("id") Long id) throws Exception {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("interface", "user");
        body.put("id", id);
        body.put("version", appVersion);
        body.put("instance", InetAddress.getLocalHost().getHostName());
        return body;
    }

    @GetMapping("/orders/{id}")
    public Map<String, Object> order(@PathVariable("id") Long id,
                                     @RequestHeader(value = "X-Consumer-Username", required = false) String consumer)
            throws Exception {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("interface", "order");
        body.put("id", id);
        body.put("version", appVersion);
        body.put("instance", InetAddress.getLocalHost().getHostName());
        body.put("consumer", consumer == null ? "anonymous" : consumer);
        return body;
    }
}
```

`X-Consumer-Username` 这个头是 APISIX 的 `jwt-auth` 插件加上的。鉴权通过后，插件把消费者的用户名、凭证 ID 塞进请求头再转发，业务代码不用再碰 token。这是我最喜欢的一个设计：鉴权在网关做完，下游只关心"是谁"。

`application.yml`：

```yaml
server:
  port: 8081
  shutdown: graceful

spring:
  application:
    name: gateway-demo
  lifecycle:
    timeout-per-shutdown-phase: 20s

management:
  endpoints:
    web:
      exposure:
        include: health,info
  endpoint:
    health:
      probes:
        enabled: true

app:
  version: v1
```

`server.shutdown: graceful` 加上 `timeout-per-shutdown-phase`，停机时先停止接新请求，把在处理的请求跑完再退。这不只是好看——发版时 APISIX 还在往这个实例转发，硬杀进程就是一批 502。

打两个包，起两个版本：

```bash
mvn clean package -DskipTests

java -jar target/gateway-demo-1.0.0.jar --server.port=8081 --app.version=v1
java -jar target/gateway-demo-1.0.0.jar --server.port=8082 --app.version=v2
```

两个进程都在宿主机上，容器里通过 `host.docker.internal:8081` 和 `:8082` 访问。

### 3.3 建 upstream 和路由：转发加限流

先建两个 upstream，各自带健康检查：

```bash
export ADMIN_KEY=edd1c9f034335f136f87ad84b625c8f1
export APISIX=http://127.0.0.1:9180/apisix/admin

# v1
curl -s -X PUT "$APISIX/upstreams/1" -H "X-API-KEY: $ADMIN_KEY" -d '
{
  "type": "roundrobin",
  "scheme": "http",
  "nodes": { "host.docker.internal:8081": 1 },
  "retries": 2,
  "checks": {
    "active": {
      "type": "http",
      "http_path": "/actuator/health",
      "healthy": { "interval": 2, "successes": 2 },
      "unhealthy": { "interval": 2, "http_failures": 3, "timeouts": 3 }
    },
    "passive": {
      "unhealthy": { "http_failures": 3, "http_statuses": [429, 500, 502, 503, 504] }
    }
  }
}'

# v2
curl -s -X PUT "$APISIX/upstreams/2" -H "X-API-KEY: $ADMIN_KEY" -d '
{
  "type": "roundrobin",
  "scheme": "http",
  "nodes": { "host.docker.internal:8082": 1 },
  "retries": 2,
  "checks": {
    "active": {
      "type": "http",
      "http_path": "/actuator/health",
      "healthy": { "interval": 2, "successes": 2 },
      "unhealthy": { "interval": 2, "http_failures": 3, "timeouts": 3 }
    }
  }
}'
```

健康检查这块值得停一下。`active` 是 APISIX 主动去探：每 2 秒打一次 `/actuator/health`，连续成功 2 次标记为健康，连续失败 3 次摘掉。`passive` 是被动统计：转发时连续出现 3 次 5xx 或超时，也摘掉。**主动加被动都配，才算兜住**——主动检查有间隔，两次检查中间的故障靠被动发现；被动只能看到真实流量经过的实例，冷实例靠主动。

`retries: 2` 让请求失败后重试其他节点。注意重试只对幂等请求安全，POST 下单这种别指望它兜底。

然后建路由，带上限流：

```bash
curl -s -X PUT "$APISIX/routes/1" -H "X-API-KEY: $ADMIN_KEY" -d '
{
  "name": "user-api",
  "uri": "/api/users/*",
  "methods": ["GET"],
  "plugins": {
    "limit-req": {
      "rate": 5,
      "burst": 10,
      "key": "remote_addr",
      "key_type": "var",
      "nodelay": true,
      "rejected_code": 429,
      "rejected_msg": "too many requests"
    },
    "prometheus": {}
  },
  "upstream_id": "1"
}'
```

这段配置的意思是：`/api/users/` 后面跟一段路径的 GET 请求，按客户端 IP 限流，每秒放行 5 个，允许瞬时突发 10 个，超了立刻返回 429，不做排队延迟。

验证一下：

```bash
for i in $(seq 1 25); do
  curl -s -o /dev/null -w "%{http_code} " "http://127.0.0.1:9080/api/users/1"
done
echo
```

你会看到一串 200 之后开始出现 429，大概在第 15 个左右开始变——5 个正常速率加 10 个突发容量。数不对也别急，`remote_addr` 是网关看到的客户端地址，在 Docker 网络里可能都是同一个 IP，前面的请求已经把桶灌了一部分。

### 3.4 加 JWT 鉴权

鉴权分两步：先建消费者，再给路由挂插件。

消费者就是"谁可以调用"，给它配一套 JWT 凭证：

```bash
curl -s -X PUT "$APISIX/consumers" -H "X-API-KEY: $ADMIN_KEY" -d '
{
  "username": "lvdonbin",
  "plugins": {
    "jwt-auth": {
      "key": "lvdonbin-key",
      "secret": "please-change-this-secret-32bytes",
      "algorithm": "HS256",
      "exp": 3600
    }
  }
}'
```

`key` 是 token 里用来定位消费者的标识，`secret` 是签名密钥，`exp` 是有效期（秒）。这三个值都要真改，文档示例里的值等于没设防。

路由挂上空配置就启用：

```bash
curl -s -X PUT "$APISIX/routes/2" -H "X-API-KEY: $ADMIN_KEY" -d '
{
  "name": "order-api",
  "uri": "/api/orders/*",
  "methods": ["GET"],
  "plugins": {
    "jwt-auth": {},
    "limit-req": { "rate": 20, "burst": 20, "key": "consumer_name", "key_type": "var", "nodelay": true }
  },
  "upstream_id": "1"
}'
```

注意这里 `key` 换成了 `consumer_name`。限流按消费者算，而不是按 IP——同一个办公网出口后面的 200 个人，按 IP 算会互相挤占配额，按消费者算才是公平的。`consumer_name` 是 `jwt-auth` 通过后由插件写入的变量。

现在申请 token。省得引第三方库，手写一个 HS256 的生成器，JDK 自带的 `javax.crypto` 就够：

```java
package com.example.gatewaydemo;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import java.nio.charset.StandardCharsets;
import java.util.Base64;

public class JwtTokenGenerator {

    private static final Base64.Encoder B64 = Base64.getUrlEncoder().withoutPadding();

    public static void main(String[] args) throws Exception {
        String token = createToken("lvdonbin-key", "please-change-this-secret-32bytes", 3600);
        System.out.println(token);
    }

    private static String createToken(String key, String secret, long ttlSeconds) throws Exception {
        long now = System.currentTimeMillis() / 1000;
        String header = B64.encodeToString("{\"alg\":\"HS256\",\"typ\":\"JWT\"}".getBytes(StandardCharsets.UTF_8));
        String payload = B64.encodeToString(
                ("{\"key\":\"" + key + "\",\"exp\":" + (now + ttlSeconds) + "}").getBytes(StandardCharsets.UTF_8));
        String signingInput = header + "." + payload;

        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(secret.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
        String signature = B64.encodeToString(mac.doFinal(signingInput.getBytes(StandardCharsets.UTF_8)));

        return signingInput + "." + signature;
    }
}
```

跑 `main`，拿到三段用点分隔的字符串。请求时放进 Authorization 头：

```bash
TOKEN=$(java -cp target/classes com.example.gatewaydemo.JwtTokenGenerator)

# 不带 token：401
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:9080/api/orders/1

# 带 token：200，响应里 consumer 是 lvdonbin
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:9080/api/orders/1
```

第二条返回的 JSON 里 `consumer` 字段应该是 `lvdonbin`，那是 Spring Boot 从 `X-Consumer-Username` 头读出来的。这条链路走通了，说明鉴权确实在网关做的，业务代码一行 token 解析都没写。

### 3.5 灰度：先按人头，再按比例

灰度第一阶段，只让测试账号看到新版本。用 `traffic-split` 匹配请求头：

```bash
curl -s -X PUT "$APISIX/routes/3" -H "X-API-KEY: $ADMIN_KEY" -d '
{
  "name": "user-api-gray",
  "uri": "/api/users/*",
  "methods": ["GET"],
  "priority": 10,
  "plugins": {
    "traffic-split": {
      "rules": [
        {
          "match": [ { "vars": [ ["http_x_gray", "==", "1"] ] } ],
          "weighted_upstreams": [
            { "upstream_id": "2", "weight": 1 },
            { "weight": 0 }
          ]
        }
      ]
    }
  },
  "upstream_id": "1"
}'
```

`priority: 10` 让它比上面那条 `user-api` 优先命中，否则永远轮不到它。匹配到 `x-gray: 1` 就走 upstream 2（v2），`weight: 0` 的那个条目代表路由本身的默认 upstream，权重给 0 就是不走。

验证：

```bash
curl -s http://127.0.0.1:9080/api/users/1
curl -s -H "x-gray: 1" http://127.0.0.1:9080/api/users/1
```

第一条 `version` 是 `v1`，第二条是 `v2`。功能没验完之前，下游调用方不知道 v2 存在。

第二阶段放开比例，比如 10%：

```bash
curl -s -X PATCH "$APISIX/routes/3" -H "X-API-KEY: $ADMIN_KEY" -d '
{
  "plugins": {
    "traffic-split": {
      "rules": [
        {
          "match": [ { "vars": [ ["http_x_gray", "==", "1"] ] } ],
          "weighted_upstreams": [
            { "upstream_id": "2", "weight": 1 },
            { "weight": 0 }
          ]
        },
        {
          "weighted_upstreams": [
            { "upstream_id": "2", "weight": 10 },
            { "weight": 90 }
          ]
        }
      ]
    }
  }
}'
```

第二条规则不带 `match`，作为兜底：10% 走 v2，90% 走 v1。多刷几次就能看到版本来回变。

回滚更简单——把权重改回去，或者直接删掉这条路由：

```bash
curl -s -X DELETE "$APISIX/routes/3" -H "X-API-KEY: $ADMIN_KEY"
```

一条命令生效，不碰 Spring Boot，不用重启网关。这才叫回滚。

## 四、踩坑经验和最佳实践

### 4.1 404 Route Not Found，但路由明明建了

**现象：** 路由建好了，`curl` 进去还是 `{"error_msg":"404 Route Not Found"}`。

**怎么查：** 先把网关里实际存在的路由列出来，别信自己以为配了什么。

```bash
curl -s "$APISIX/routes" -H "X-API-KEY: $ADMIN_KEY" | python3 -m json.tool | grep -E '"uri"|"name"|"priority"'
```

**根因：** 九成是 URI 模式不匹配。`/api/users/*` 只吃一层路径，`/api/users/1/orders` 匹配不上；`/api/users` 结尾没斜杠，对 `/api/users/1` 也不匹配。剩下一成是 `methods` 限制了没注意，或者请求带了别的 Host。

**怎么修：** 按实际层级写模式。要匹配多层就写 `/api/users/*/*`；要一网打尽就写 `/api/*`，但那样会把别的接口也吃进去，配合 `priority` 分层管理。改完立刻生效，不用重启。

### 4.2 限流配额莫名翻倍

**现象：** 配了每秒 10 次，压测发现能过 40 次。日志里 429 也有，但比例不对。

**怎么查：** 先数实例和 worker。

```bash
docker exec apisix ps aux | grep nginx | wc -l
curl -s http://127.0.0.1:9091/apisix/prometheus/metrics | grep -c apisix_http_status
```

再看路由上是不是只有 `limit-req` 没配 `policy`。

**根因：** `limit-req` 默认本地计数，每个 worker 一份。你以为在限整个集群，实际在限每个 worker。

**怎么修：** 换成 Redis 共享计数，多写四个字段：

把它塞进路由的 `limit-req` 里，整条路由重新 PUT 一遍：

```bash
curl -s -X PUT "$APISIX/routes/1" -H "X-API-KEY: $ADMIN_KEY" -d '
{
  "name": "user-api",
  "uri": "/api/users/*",
  "methods": ["GET"],
  "plugins": {
    "limit-req": {
      "rate": 5,
      "burst": 10,
      "key": "remote_addr",
      "key_type": "var",
      "nodelay": true,
      "rejected_code": 429,
      "policy": "redis",
      "redis_host": "127.0.0.1",
      "redis_port": 6379,
      "redis_database": 0,
      "redis_timeout": 1000
    }
  },
  "upstream_id": "1"
}'
```

改完重新 PUT 路由即可。**顺带提醒：** Redis 挂了限流会失效，要么放行要么全拒，取决于插件配置。限流是保护措施，不是安全边界，别把全部希望押在它身上。

### 4.3 etcd 一挂，配置就改不动了

**现象：** Admin API 调了，返回超时或者 500；APISIX 日志里反复刷 `failed to fetch data from etcd`。

**怎么查：**

```bash
docker exec apisix-etcd etcdctl endpoint health
docker exec apisix tail -50 /usr/local/apisix/logs/error.log | grep -i etcd
```

**根因：** etcd 单点、磁盘写满、或者和 APISIX 挤在同一台机器上被 OOM。etcd 对磁盘延迟很敏感，上了机械盘或者磁盘打满，watch 会断开。

**怎么修：** etcd 至少三节点，别和 APISIX 部署在同一台机器；磁盘给 SSD；监控 `etcd_server_has_leader` 和 `etcd_disk_wal_fsync_duration_seconds`。**另外要清楚：etcd 挂掉时存量流量不会立刻断**，worker 内存里还有旧配置，这是它设计上的降级。但新实例起不来、新路由配不了，这段时间你的扩容能力是零。

### 4.4 发版那几分钟，502 集中爆发

**现象：** 每次滚动发布，监控上 502 突然冒一截，十几秒后恢复。

**怎么查：**

```bash
curl -s http://127.0.0.1:9091/apisix/prometheus/metrics | grep apisix_upstream_status
docker exec apisix tail -100 /usr/local/apisix/logs/error.log | grep -E 'connect.*failed|prematurely closed'
```

`apisix_upstream_status` 按 upstream 和状态码分组，能直接看到哪个上游在掉。日志里如果是 `connect() failed (111: Connection refused)`，说明连接被拒；如果是 `upstream prematurely closed connection`，说明进程在退出但连接还在。

**根因：** 两个叠加。一是进程被硬杀，正在处理的请求直接断；二是 Nginx 到上游的 keepalive 连接池里存着已经关闭的连接，请求复用到就 502。

**怎么修：** 三件事一起做才有效——Spring Boot 开 `server.shutdown: graceful` 并给足超时；K8s 或注册中心里先摘流量再停进程；APISIX 的 upstream 配 `retries` 和被动健康检查。只做第一件，keepalive 的坑还在。

## 五、性能对比和技术选型

**纯 Java 团队做微服务，Spring Cloud Gateway 够用；多语言、要热更新、要独立管控，选 APISIX。**

| 维度 | APISIX | Spring Cloud Gateway | Nginx | Kong |
| --- | --- | --- | --- | --- |
| 部署形态 | 独立进程（Nginx + Lua） | Java 进程内 | 独立进程 | 独立进程（Nginx + Lua） |
| 配置生效 | 写 etcd，秒级热更新 | 需刷新路由或重启 | 改文件后 reload | 写库或声明式文件 |
| 扩展方式 | Lua 或多语言插件 | Java Filter | C 模块或 Lua | Lua / Go / JS 插件 |
| 语言无关 | 是 | 否，只服务 Java | 是 | 是 |
| 运维成本 | 高，多一套 etcd | 低 | 中 | 中高 |
| 适合规模 | 多服务、多语言、流量治理重 | 纯 Java 微服务 | 静态资源、反向代理 | 中大型、要商业支持 |

几个判断标准，直接用：

- **团队全是 Java，服务不超过 20 个**：Spring Cloud Gateway。路由跟着应用一起发布，不需要单独的存储和运维。
- **已经有一堆非 Java 服务**：APISIX 或 Kong。让网关管所有语言的入口，比每种语言维护一套网关便宜。
- **只是要反代和静态资源**：Nginx 就够，别为了"云原生"给自己加戏。
- **要商业支持和统一控制台**：Kong。APISIX 是 Apache 项目，企业版能力在 API7，选之前先确认需求落在哪个版本。

性能上，APISIX 基于 Nginx 的事件模型，延迟在毫秒级，单机吞吐能到万级 QPS，具体数字跟机器、插件数量、是否用 Redis 限流强相关。**别信任何脱离场景的 benchmark 数字，包括官方那份**——它的测试环境和你线上不一样。要评估就自己压：把要用的插件全开，用真实请求体压一轮，看 P99。

## 六、总结

网关这层东西，价值不在"多了一个组件"，在于把限流、鉴权、灰度这些横切关注点从业务代码里彻底剥离。剥离之后，改阈值不用发版，灰度回滚不碰应用，新服务接入只加一条路由。

APISIX 这套用下来，几个关键点值得记住：

- 配置存 etcd，Admin API 写入，worker watch 后热更新，所以 etcd 是高可用前提，不是可选项。
- 路由匹配是 radixtree 前缀树，星号只吃一层路径，404 先查这个。
- `limit-req` 默认本地计数，多实例部署必须换 Redis，否则配额乘上实例数。
- `traffic-split` 按权重分流是轮询近似，按用户稳定分流要用一致性哈希。
- 发版 502 是 keepalive 加重试时机不对的组合拳，优雅停机、先摘流量、重试三件一起上。

真要说什么时候别上，就一句：如果你的团队没人为 etcd 的告警负责，那这个网关迟早会变成半夜叫你的那个东西。工具选对了是杠杆，选错了是负债。

文 / 会编程的吕洞宾

## 参考资料

- [traffic-split 插件文档](https://apisix.apache.org/docs/apisix/plugins/traffic-split/)
- [limit-req 插件文档](https://apisix.apache.org/docs/apisix/plugins/limit-req/)
- [jwt-auth 插件文档](https://apisix.apache.org/docs/apisix/plugins/jwt-auth/)
- [APISIX Admin API](https://apisix.apache.org/docs/apisix/admin-api/)
- [APISIX 健康检查教程](https://apisix.apache.org/docs/apisix/tutorials/health-check/)
- [Spring Boot Graceful Shutdown](https://docs.spring.io/spring-boot/reference/web/graceful-shutdown.html)
