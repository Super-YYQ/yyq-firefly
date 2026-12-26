---
title: 双 VPS 无面板中转实战：FlClash 断线保护与 200 毫秒延迟排查
description: >-
  用 sing-box 分开直出与中转，把六个节点放进同一条 FlClash 订阅。通过两次断网演练确认出口不会切换，再用 DNS 对照实验解释中转多出的
  200 毫秒。
tags:
  - VPS
  - sing-box
  - FlClash
  - Hysteria2
  - DNS
category: 网络与服务器
published: 2026-12-26T00:00:00.000Z
draft: false
---

两台 VPS 之间的往返延迟只有 1 毫秒。用同一台电脑访问 Google 测速页，线路机直出约 160 毫秒，加一跳却要 360 毫秒。最后只改了落地机的 DNS，两条中转都回到了 160 毫秒左右。

这套配置还有一条更重要的验收标准。**选中落地机出口后，落地机失联，业务连接必须失败。** 即使线路机此时还能正常上网，也不能替中转请求访问目标网站。做完配置后，我分别模拟了连接被拒绝和数据包被静默丢弃，检查了新请求和已建立的连接。

## 1. 先弄清六个节点分别从哪里出去

线路机 A 负责接入客户端，落地机 B 提供指定的公网出口。两台机器都是自己的，B 上已经有可用的 VLESS + REALITY 和 Hysteria2（下文简称 HY2）。需要从零准备 B 时，先看 [[50-Tutorials/网络与域名/Debian VPS 双协议搭建与 FlClash 分流|Debian VPS 双协议搭建与 FlClash 分流]]。那篇教程里的自动回退适合在同一个出口内切协议，这里不能跨出口回退。

| FlClash 中的用途 | VLESS 入口 | HY2 入口 | 网站看到的出口 |
| --- | --- | --- | --- |
| 经 A 中转到 B | A 的 TCP 9443 | A 的 UDP 8443 | B |
| A 直出 | A 的 TCP 8443 | A 的 UDP 443 | A |
| B 直连 | B 的 TCP 443 | B 的 UDP 443 | B |

这就是六个节点。选择「中转 HY2」时，只有客户端到 A 这一段使用 HY2。A 到 B 始终使用 VLESS + REALITY、TCP 和 Vision。B 直连的两个节点保留作手动备用。

实测环境为 A 上的 Debian 12、[sing-box 1.14.11](https://github.com/SagerNet/sing-box/releases/tag/v1.14.11)，B 上的 Debian 13，以及 Windows 上的 FlClash 0.9.7。示例用 `192.0.2.10` 代表 A、`198.51.100.20` 代表 B、`edge.example.com` 代表 A 的域名。部署时替换这些文档示例值和所有尖括号字段。Linux 管理命令在对应机器的 root 终端执行。

### 先测机间链路，再选中转协议

在两端分别执行下列命令，B 上把地址换成 A。第一条看往返和丢包，第二条在 IPv4 下试探能否通过 1500 字节且不分片的包。

```bash
ping -4 -n -q -c 120 -i 0.25 -W 1 198.51.100.20
ping -4 -n -c 4 -M do -s 1472 198.51.100.20
```

两端各发 120 个包，平均往返均为 0.97 毫秒，未观察到丢包。再用仅允许对端连接的临时测试程序，双向传输 24 MiB 的 TCP 数据，按不同速率发送带序号的 1400 字节 UDP 负载。测试结束就关闭临时端口。

| 项目 | A 发往 B | B 发往 A |
| --- | ---: | ---: |
| TCP 单连接，两轮 | 191.1～191.6 Mbps | 191.3～191.4 Mbps |
| UDP 100 Mbps 丢包率 | 0～0.10% | 0% |
| UDP 125 Mbps 丢包率 | 3.60～3.65% | 0% |
| UDP 200 Mbps 丢包率 | 19.74% | 3.23% |

A 发往 B 在 125 Mbps 时两次都出现了丢包。考虑到 TCP 表现和 B 已有的服务，我选择复用 B 的 VLESS。短时吞吐量不能当作日常代理速度，也不能据此断言所有 UDP 隧道都慢。

## 2. 在 A 上准备证书和两个独立服务

1. 给 A 添加独立的 DNS A 记录，指向 A 的公网 IPv4。在 Cloudflare 里选「仅 DNS」。这会公开 A 的地址。用 `ss -lntup` 核对端口，保留管理通道，按上表检查云防火墙和主机入站规则。
2. 从官方发行页下载适配架构的 sing-box，核对发行文件的 SHA-256，将程序放在 `/opt/edge/sing-box`。为直出和中转各建一个无登录权限的系统用户。下文的路径和服务名均已统一为示例名称。
3. A 的 TCP 80 用于证书验证，TCP 443 由 Nginx 提供本地 REALITY 握手目标和 HTTPS 订阅。HY2 可以同时使用 UDP 443。已有站点时先确认虚拟主机和证书路径，避免覆盖现有配置。

```bash
apt-get update
apt-get install --no-install-recommends nftables nginx-light certbot
install -d -m 0700 /etc/edge
for role in direct relay; do
  useradd --system --user-group --no-create-home \
    --home-dir /nonexistent --shell /usr/sbin/nologin "edge-$role"
done
/opt/edge/sing-box version
```

先让 Nginx 在 80 端口从 `/var/www/html` 提供 `/.well-known/acme-challenge/`。确认外网能访问验证目录后，申请证书。

```bash
certbot certonly --webroot -w /var/www/html -d edge.example.com
```

签发后配置 Nginx 的 HTTPS 站点。下面省略了独立的 80 端口验证站点。准备好 `/var/lib/edge-profiles` 目录，所有者为 root，组为 Nginx 工作进程的组，Debian 默认用 `www-data`，目录权限 `0750`。

```nginx
server {
    listen 443 ssl http2;
    server_name edge.example.com;
    ssl_certificate /etc/letsencrypt/live/edge.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/edge.example.com/privkey.pem;
    access_log off;
    error_log /var/log/nginx/edge-error.log crit;

    location ~ "^/[a-zA-Z0-9_-]{43}\\.yaml$" {
        root /var/lib/edge-profiles;
        types {}
        default_type text/yaml;
        add_header Cache-Control "private, no-store" always;
        try_files $uri =404;
    }
    location / { return 404; }
}
```

执行 `nginx -t && systemctl reload nginx`。用以下命令验证本机握手路径，预期证书校验成功且根路径返回 404。

```bash
curl -I --resolve edge.example.com:443:127.0.0.1 https://edge.example.com/
```

## 3. 让中转实例只有一个出站

在 A 上为两个实例分别运行一遍下面的命令，依次得到 UUID、REALITY 密钥对、短 ID 和 HY2 密码。输出保存在自己的密码管理器里。每个实例单独生成，A 的服务端私钥不放进订阅。

```bash
/opt/edge/sing-box generate uuid
/opt/edge/sing-box generate reality-keypair
openssl rand -hex 8
openssl rand -hex 32
```

下面是 A 的 `/etc/edge/relay.json`。入站填写 A 的中转凭据。出站照抄 B 已验证可用的**客户端**参数，特别是 B 的服务器名、公钥和短 ID。A 不需要 B 的服务端私钥。

```json
{
  "log": { "level": "warn" },
  "inbounds": [
    {
      "type": "vless", "tag": "vless-in",
      "listen": "0.0.0.0", "listen_port": 9443,
      "users": [{ "name": "owner", "uuid": "<A_RELAY_UUID>", "flow": "xtls-rprx-vision" }],
      "tls": {
        "enabled": true, "server_name": "edge.example.com",
        "reality": {
          "enabled": true,
          "handshake": { "server": "127.0.0.1", "server_port": 443 },
          "private_key": "<A_RELAY_PRIVATE_KEY>",
          "short_id": ["<A_RELAY_SHORT_ID>"]
        }
      }
    },
    {
      "type": "hysteria2", "tag": "hy2-in",
      "listen": "0.0.0.0", "listen_port": 8443,
      "users": [{ "name": "owner", "password": "<A_HY2>" }],
      "tls": {
        "enabled": true, "server_name": "edge.example.com",
        "certificate_path": "/run/credentials/edge-relay.service/chain.pem",
        "key_path": "/run/credentials/edge-relay.service/key.pem"
      }
    }
  ],
  "outbounds": [{
    "type": "vless", "tag": "via-b",
    "server": "198.51.100.20", "server_port": 443,
    "uuid": "<B_UUID>", "flow": "xtls-rprx-vision",
    "packet_encoding": "xudp",
    "tls": {
      "enabled": true, "server_name": "<B_SERVER_NAME>",
      "utls": { "enabled": true, "fingerprint": "chrome" },
      "reality": {
        "enabled": true, "public_key": "<B_PUBLIC_KEY>",
        "short_id": "<B_SHORT_ID>"
      }
    }
  }],
  "route": { "final": "via-b" }
}
```

创建另一个文件 `/etc/edge/direct.json`。保留相同的日志和入站结构，将 VLESS 端口改为 8443、HY2 改为 443，换成 A 直出专用的整套凭据。两处证书路径中的 `edge-relay.service` 都改成 `edge-direct.service`。将顶层的 `outbounds` 和 `route` 替换为以下三个字段。

```json
{
  "dns": { "servers": [{ "type": "local", "tag": "system" }] },
  "outbounds": [{ "type": "direct", "tag": "local-exit" }],
  "route": {
    "final": "local-exit",
    "default_domain_resolver": { "server": "system", "strategy": "ipv4_only" },
    "rules": [{ "ip_is_private": true, "action": "reject" }]
  }
}
```

两个 JSON 文件均由 root 持有，权限设为 `0600`。直出实例需要解析公网域名。中转实例直接连接 B 的固定 IP，不在 A 上为中转业务增加直出解析路径。

## 4. 用系统防火墙限制中转进程

应用层只给中转配置一个出站，再用 [nftables 的套接字用户匹配](https://manpages.debian.org/bookworm/nftables/nft.8.en.html)限制 `edge-relay` 这个用户新建的连接。先用 `nft list tables` 确认没有同名表。下方的 `flush table` 只用于本例专用表，不要清空整机规则。

在 A 上写入 `/etc/edge/guard.nft`。放行本机 443 是为了 REALITY 握手，另外两条 `ct direction reply` 允许服务端把数据发回已经接入的客户端。更换 B 的地址或入口端口时要同步更新规则。

```nft
add table inet edge_guard
flush table inet edge_guard
table inet edge_guard {
    chain relay_only {
        ip daddr 198.51.100.20 tcp dport 443 counter accept
        ip daddr 127.0.0.1 tcp dport 443 counter accept
        ct direction reply tcp sport 9443 counter accept
        ct direction reply udp sport 8443 counter accept
        counter reject with icmpx type admin-prohibited
    }
    chain output {
        type filter hook output priority filter; policy accept;
        meta skuid "edge-relay" jump relay_only
    }
}
```

把以下单元保存为 `/etc/systemd/system/edge-relay.service`。由 systemd 用 [LoadCredential](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html) 把配置和证书交给非特权进程。带 `+` 的启动前命令以特权加载规则，加载失败时服务不会启动。单元与规则文件只能由管理员修改。

```ini
[Unit]
Description=Edge relay
After=network-online.target nginx.service nftables.service
Wants=network-online.target nginx.service

[Service]
User=edge-relay
Group=edge-relay
LoadCredential=server.json:/etc/edge/relay.json
LoadCredential=chain.pem:/etc/letsencrypt/live/edge.example.com/fullchain.pem
LoadCredential=key.pem:/etc/letsencrypt/live/edge.example.com/privkey.pem
ExecStartPre=+/usr/sbin/nft -f /etc/edge/guard.nft
ExecStartPre=/opt/edge/sing-box check -c %d/server.json
ExecStart=/opt/edge/sing-box run -c %d/server.json
Restart=on-failure
RestartSec=4
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=yes
UMask=0077

[Install]
WantedBy=multi-user.target
```

再保存一份为 `edge-direct.service`，按下表修改。直出服务监听 UDP 443，需要绑定低端口的权限。

| 配置项 | 直出实例 |
| --- | --- |
| Description | Edge direct |
| User、Group | 均为 `edge-direct` |
| 配置文件来源 | `LoadCredential=server.json:/etc/edge/direct.json` |
| 加载防火墙的那一行 | 替换成 `AmbientCapabilities=CAP_NET_BIND_SERVICE` |

保留两边的配置检查命令。运行凭据目录只在 systemd 启动服务时提供，直接在普通终端运行相同的 `check` 命令会找不到证书。

```bash
nft -c -f /etc/edge/guard.nft
systemd-analyze verify /etc/systemd/system/edge-{direct,relay}.service
systemctl daemon-reload
systemctl enable --now edge-relay.service edge-direct.service
systemctl is-active edge-relay edge-direct
nft list table inet edge_guard
ss -lntup
```

确认两项服务都是 `active`，入口与端口表一致。用以下命令让中转用户尝试访问一个未获放行的公网地址，预期连接失败，并且最后一条拒绝规则的计数增加。仅看到超时不足以证明防火墙生效。

```bash
runuser -u edge-relay -- curl --noproxy '*' -I --max-time 4 https://1.1.1.1/
nft list chain inet edge_guard relay_only
```

若其他防火墙管理程序会重建整套规则，应把专用表纳入其加载流程，并在重载后复查。单元的启动前检查不会监控运行期间的规则变化。

### 证书续期后让服务读取新证书

把以下内容作为可执行文件放到 `/etc/letsencrypt/renewal-hooks/deploy/edge-services`。systemd 的凭据在服务启动时装载，续期后要重新启动对应实例，现有连接会短暂中断。

```sh
#!/bin/sh
set -eu
[ "$RENEWED_LINEAGE" = /etc/letsencrypt/live/edge.example.com ] || exit 0
nginx -t
systemctl reload nginx
systemctl try-restart edge-relay.service edge-direct.service
```

用 `systemctl list-timers certbot.timer` 查看计划，用 `certbot renew --dry-run --cert-name edge.example.com` 演练签发。默认的续期演练不能代替对部署钩子的单独验证。可以在维护窗口设置好 `RENEWED_LINEAGE` 后手动执行钩子，复查服务状态、规则表和两个入口。

## 5. 一条私有订阅管理六个节点

FlClash 的节点参数来自三个位置。A 的两套入站各生成两个节点，B 的两个节点复用已经验证过的客户端参数。中转节点的 `server` 始终填 A。下面给出中转这对节点的写法。

```yaml
proxies:
  - name: 中转 VLESS
    type: vless
    server: 192.0.2.10
    port: 9443
    uuid: "<A_RELAY_UUID>"
    network: tcp
    tls: true
    udp: true
    flow: xtls-rprx-vision
    packet-encoding: xudp
    servername: edge.example.com
    client-fingerprint: chrome
    reality-opts:
      public-key: "<A_RELAY_PUBLIC_KEY>"
      short-id: "<A_RELAY_SHORT_ID>"
  - name: 中转 HY2
    type: hysteria2
    server: 192.0.2.10
    port: 8443
    password: "<A_HY2>"
    sni: edge.example.com
    skip-cert-verify: false
    udp: true
```

在同一个 `proxies` 数组中补上直出和 B 直连的四项。A 直出换端口时也要换 UUID、公钥、短 ID 和密码。B 的两个节点保留原服务器名和证书校验方式，名称与下列分组一一对应。将下列字段放在 YAML 顶层。

```yaml
mode: rule
allow-lan: false
ipv6: false
profile:
  store-selected: true
dns:
  enable: true
  ipv6: false
  enhanced-mode: fake-ip
  respect-rules: true
  proxy-server-nameserver: [1.1.1.1]
  nameserver:
    - https://1.1.1.1/dns-query
    - https://8.8.8.8/dns-query
proxy-groups:
  - name: 手动选择出口
    type: select
    proxies:
      - 中转 VLESS
      - 中转 HY2
      - 直出 VLESS
      - 直出 HY2
      - 落地直连 VLESS
      - 落地直连 HY2
rules:
  - MATCH,手动选择出口
```

在 A 的私有终端用 `python3 -c 'import secrets; print(secrets.token_urlsafe(32))'` 生成 43 个字符的随机文件名主体，追加 `.yaml` 后保存到 `/var/lib/edge-profiles/`，文件属主和组为 `root:www-data`，权限为 `0640`。订阅地址由 HTTPS 域名、斜杠和这个文件名组成。

- 导入前确认正确路径返回 YAML，根路径和随机错误路径都返回 404。用本地内核验证，避免把订阅交给在线转换器。
- 以后更新内容时保留文件名，先校验新文件，再在同一文件系统内原子替换。客户端刷新原订阅即可。
- **拿到网址就能读取六个节点的接入凭据。** 网址丢失或外泄时，撤销旧路径并轮换可能泄露的节点凭据。不要公开真实订阅、二维码或含参数的扩展脚本。

### 可选的本地扩展

我还保留了一台独立 VPS 的 VLESS 和 HY2，只通过本地 `main(config)` 脚本加入。这样在线订阅仍是六个，启用扩展后本机看到八个。分流脚本的基础写法见 [[50-Tutorials/网络与域名/美国 VPS 搭建 AI 专用出口 Xray REALITY 与 FlClash 分流教程|AI 专用出口与动态分流]]。迁移到这条订阅时，有四处容易遗漏。

1. 按名称合并额外节点，重载时去重。主组改用「手动选择出口」，保留原来的中转首项，移除机场地区测速组。
2. `AI-Exit` 单独手选，默认使用额外的 VLESS，也能选择跟随主组。仅改变主组不会覆盖独立的 AI 分流。要求 AI 也走 B 时，把 AI 组设成跟随主组，再核对应用实际命中的规则。
3. 在 `listeners` 添加名为 `ai-in` 的 SOCKS 入口，只监听 `127.0.0.1:5480`，关闭 UDP，留空 `proxy`。按 [FlClash 0.9.7 的入站限制](https://github.com/concord-net/FlClash/releases/tag/v0.9.7)，仅为自己控制的在线订阅开启「信任此订阅」，否则脚本生成的监听可能被移除。
4. 将下面的规则插到专用入口和应用分流之前。之后依次放 Android 应用、AI 域名规则集、核心域名、自定义站点和 Google 通用规则，最后保留主组的 `MATCH`。AI 规则集的下载和专用 DNS 也跟随 `AI-Exit`。

```yaml
- DOMAIN,locationhistory.googleapis.com,REJECT
- DOMAIN,locationhistory-pa.googleapis.com,REJECT
- DOMAIN,userlocations.googleapis.com,REJECT
- DOMAIN,geolocation.googleapis.com,REJECT
- IN-NAME,ai-in,AI-Exit
```

这四条规则只能阻止相应域名的请求。账号地区、设备定位和 IP 归属仍会影响服务看到的位置。

## 6. 验收时故意让 B 失联

在 FlClash 主组分别选择两个中转节点。用会命中主组的地址检查出口。如果把某个 IP 查询站写进了 AI 专用规则，它只能证明 AI 组的出口。

```bash
# 客户端执行。将 7890 换成本机 FlClash 混合端口。
curl -fsS --proxy http://127.0.0.1:7890 https://www.cloudflare.com/cdn-cgi/trace
```

找到输出的 `ip=` 行。正常时应为 B。测试期间保持 A 直出可用作为对照，不需要停掉 B 上其他人或设备正在使用的服务。

下面在 A 上只阻断中转进程到 B 的连接，会短暂中断这两个中转节点。每次开一个新的管理终端执行测试，用独立定时任务兜底清理。每次只做一种故障，恢复后再测下一种。

```bash
set -eu
table="edge_test_$$"
systemd-run --on-active=90s --unit="$table" \
  /usr/sbin/nft delete table inet "$table"
nft add table inet "$table"
nft "add chain inet $table output { type filter hook output priority -5; policy accept; }"
nft add rule inet "$table" output meta skuid '"edge-relay"' \
  ip daddr 198.51.100.20 tcp dport 443 counter reject with tcp reset
nft list table inet "$table"
```

第一次用 `reject with tcp reset` 模拟明确拒绝，第二次把它换成 `drop` 模拟无响应。每次做完在同一终端执行 `nft delete table inet "$table"` 和 `systemctl stop "$table.timer"`。若已经自动清理，直接检查 `nft list tables`，确认常驻的 `edge_guard` 仍在。

| 检查对象 | 故障期间实测 | 恢复后 |
| --- | --- | --- |
| 中转已有 HTTPS 连接 | 断开或超时 | 新连接从 B 出口访问 |
| 中转新建 HTTPS、UDP 和代理内 DNS 请求 | 失败或超时 | 恢复，出口仍是 B |
| A 直出对照组 | 正常，出口为 A | 仍为 A |

验收时用持久 HTTPS 连接查已有会话，用新连接重复查询，用 SOCKS5 的 UDP 转发测试 STUN 出口和 DNS 应答。只测一次网页无法证明 UDP 行为。这个保证限于命中中转的请求，绕过代理的软件、显式直连规则和切换前已经建立的其他直出连接都不在范围内。

## 7. 追查中转多出的 200 毫秒

同一台电脑、同一套配置，FlClash 开启统一延迟，测速地址为 `https://www.gstatic.com/generate_204`。我用临时客户端实例对同一 HTTPS 连接连续发 HEAD 请求。下表取三轮中第二次请求耗时的中位数，尽量排除首次握手。

| 测试条件 | A 直出 | 经 A 中转到 B |
| --- | ---: | ---: |
| 原 Google 测速地址 | 159～162 ms | 346～371 ms |
| 换 Cloudflare 测速页 | 169～170 ms | 166～168 ms |
| 固定到 A 解析出的同一个 Google 地址 | 160～164 ms | 165 ms |

换成 Cloudflare 只用于对照。固定地址时保持原 URL 和 TLS 服务器名，差距也消失了。于是把检查点移到 B 的 DNS。

### 在两端分别测最后一段

```bash
getent ahostsv4 www.gstatic.com
url=https://www.gstatic.com/generate_204
curl -4 --noproxy '*' -fsSI --http1.1 --max-time 6 \
  -w 'ip=%{remote_ip} new=%{num_connects} first=%{time_starttransfer}\n' \
  -o /dev/null "$url" -o /dev/null "$url" -o /dev/null "$url"
```

`first` 的单位是秒。看后两行的 `new=0`，这表示请求复用了连接。A 访问 `142.251.x.x` 约 0.8 毫秒，B 访问 `203.208.40.2` 却要 193 毫秒。两者相差的时间几乎完整解释了客户端多出的延迟。

在 B 的同一条 curl 命令中临时加入 `--resolve "www.gstatic.com:443:<A本次解析到的IPv4>"`，响应也降至约 0.8 毫秒。这个参数只用于实验，长期写进 hosts 会失去动态调度能力。

### 分清加密传输与按网段调度

B 的系统解析器是 systemd-resolved，当前上游为 `8.8.8.8`。`/etc/hosts` 没有相关覆盖。下面的对照需要 `dig`，Debian 可安装 `dnsutils`。

```bash
resolvectl status
resolvectl query -4 www.gstatic.com
dig @8.8.8.8 www.gstatic.com A +short
dig @8.8.8.8 www.gstatic.com A +subnet=0.0.0.0/0 +short
dig @1.1.1.1 www.gstatic.com A +short
```

ECS（EDNS Client Subnet）让解析器传递客户端的大致网段，权威服务器可以据此选择应答。[Google Public DNS 的说明](https://developers.google.com/speed/public-dns/docs/doh/json)给出了不传来源网段的查询参数。用同一个 HTTPS 解析端点做对照，排除仅在明文查询上发生的差异。

```bash
query='https://dns.google/resolve?name=www.gstatic.com&type=A'
curl -fsS "$query"
curl -fsS "$query&edns_client_subnet=0.0.0.0/0"
```

| B 上的查询 | 当时返回的地址 |
| --- | --- |
| Google 普通 DNS、TCP 查询、加密 DNS | 203.208.40.2 |
| 显式带上 B 所在的公网网段 | 203.208.40.2 |
| 同一 Google 解析器，关闭来源网段提示 | 142.251.x.x |
| Cloudflare 解析器 | 142.251.x.x |

`fonts.googleapis.com` 也有类似差异。与此同时，YouTube 未登录首页返回的地区代码为 `US`，Cloudflare 识别的出口国家也是美国。证据支持**部分域名受来源网段调度影响**。单个静态资源地址不能证明整个出口或登录账号的地区发生了变化。

### 只在 B 上改解析，保留原节点

[Cloudflare 公共 DNS](https://developers.cloudflare.com/1.1.1.1/faq/) 对普通查询不向权威服务器发送 ECS。这次选择它是为了解决网段调度问题。使用 [DNS over TLS](https://developers.cloudflare.com/1.1.1.1/encryption/dns-over-tls/) 还有一个实测原因，B 访问备用地址的 UDP 53 连续超时，两台解析器的 TCP 853 都通过了证书和解析验证。

以下步骤仅适用于由 systemd-networkd 管理、使用 systemd-resolved 的机器。先看 `networkctl status` 中的 Network File 和 `resolvectl status` 中的当前 DNS、TLS 状态、域名路由。使用其他管理器、自带内网解析或者代理内核指定了独立 DNS 时，先确认实际查询路径。

```bash
networkctl status eth0
resolvectl status eth0
for server in 1.1.1.1 1.0.0.1; do
  dig @"$server" +tls +tls-ca +tls-hostname=one.one.one.one \
    +time=4 +tries=1 www.gstatic.com A +short
done
```

两端都成功后再临时切换。这会影响 B 上经该网卡解析的其他应用。保留一个按 IP 登录的 SSH 会话，先安排回滚。本例原配置为 `8.8.8.8 1.1.1.1`，TLS 关闭。**如果原值不同，请先替换回滚命令和网卡名。**

```bash
job="dns-restore-$$"
systemd-run --unit="$job" --on-active=180s /bin/sh -c \
  'resolvectl dnsovertls eth0 no; resolvectl dns eth0 8.8.8.8 1.1.1.1; resolvectl flush-caches'
```

确认定时器创建成功后，再执行以下命令。

```bash
resolvectl dns eth0 '1.1.1.1#one.one.one.one' '1.0.0.1#one.one.one.one'
resolvectl dnsovertls eth0 yes
resolvectl flush-caches
resolvectl status eth0
resolvectl query --cache=no -4 www.gstatic.com
getent ahostsv4 fonts.googleapis.com
```

重跑上面的 curl 三次请求，验证常用网站、两种协议和原服务状态。若有异常，保留定时器等待恢复。若验证通过，在倒计时内执行 `systemctl stop "$job.timer"`，再次确认实时设置仍然正确，再持久化。

这台机器的 Network File 为 `/run/systemd/network/10-netplan-eth0.network`，由 Netplan 自动生成。按 [systemd.network 的配置合并规则](https://manpages.debian.org/trixie/systemd/systemd.network.5.en.html)单独保存覆盖项。

在 `/etc/systemd/network/10-netplan-eth0.network.d/` 下新建 `90-cloudflare-dns.conf`，由 root 持有。目录名取实际 Network File 的文件名再加 `.d`。若已存在同名文件，先检查内容，避免覆盖。

```ini
[Network]
DNS=
DNS=1.1.1.1#one.one.one.one
DNS=1.0.0.1#one.one.one.one
DNSOverTLS=yes
```

空的 `DNS=` 清除先前配置的静态服务器列表。使用 DHCP 或 IPv6 路由通告的机器还应检查是否会自动加入其他解析器。本例没有重启网络，实时设置已经生效，持久化文件已写入，尚未通过整机重启验证。下次维护重启后应再查 `resolvectl status eth0`。要撤回时，只移走本次新增的配置片段，并用先前记录的值恢复实时 DNS、TLS 和缓存。

### 用原测速页收尾

B 访问原 Google 测速页的复用连接耗时从约 193 毫秒降至约 1 毫秒。最后一轮测试仍用原地址，VLESS 中转为 **161 毫秒**，HY2 中转为 **167 毫秒**，A 直出分别为 159 和 165 毫秒。B 上两个原服务的进程号和启动时间都没有变化。

如果再遇到类似情况，先比较不同目标，再比较同一目标 IP，最后才调整 DNS。这样既能找到延迟出现在哪一段，也能用原来的测量方法确认修复有效。
