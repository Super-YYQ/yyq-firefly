---
title: Debian VPS 双协议搭建：VLESS REALITY、Hysteria2 与 FlClash 分流
description: >-
  在同一台 Debian VPS 上部署 Mihomo VLESS REALITY 和 Hysteria2，验证出口与自动回退，并把两个节点接入现有
  FlClash 分流。
tags:
  - VPS
  - Mihomo
  - REALITY
  - Hysteria2
  - FlClash
category: 网络与服务器
published: 2026-12-03T00:00:00.000Z
draft: false
---

在一台只有公网 IPv4 的 Debian VPS 上，可以同时运行 VLESS + REALITY 和 Hysteria2。两项服务分别监听 `443/TCP` 和 `443/UDP`。独立客户端配置可以让 Hysteria2 优先、VLESS 备用。已有订阅的 FlClash 用户则可以把两个节点加进 `AI-Exit` 和「节点选择」，按需手动切换。

本文按 Debian 13 x86-64、systemd、Mihomo v1.19.34 和 Hysteria2 v2.14.0 的实测环境整理。需要 VPS 的管理员权限，以及放行对应 TCP 和 UDP 端口的权限。`203.0.113.10` 是文档示例地址，尖括号中的值由读者在本机生成并填写。已有单节点和 AI 域名分流的设置见 [[50-Tutorials/网络与域名/美国 VPS 搭建 AI 专用出口 Xray REALITY 与 FlClash 分流教程|原来的 Xray 与 AI 分流教程]]。[RFC 5737 文档地址说明](https://www.rfc-editor.org/rfc/rfc5737.html)

## 1. 先检查服务器

通过服务商控制台核对 SSH 主机指纹，登录 VPS 后，在 Linux Shell 执行以下检查。

```bash
cat /etc/os-release
uname -m
free -h
df -h / /var/tmp /run
timedatectl show -p NTPSynchronized
sudo ss -lntup 'sport = :443'
```

确认时钟已同步，并分别检查 `443/TCP` 和 `443/UDP`。如果有 Web 服务占用 TCP 443，可以为 VLESS 选另一个空闲端口，并同步调整客户端和防火墙。主机防火墙和服务商安全组都要放行实际使用的协议及端口。修改入站规则前，先确认当前 SSH 端口可以继续登录。

VLESS 服务端使用 Mihomo 原生监听器。Mihomo 文档注明了与 Xray v26.7.11 及后续版本的 REALITY 兼容性问题。若沿用原来的 Xray 节点，先通过自己使用的 FlClash 内核实测，再决定是否升级服务端。[Mihomo VLESS 监听器](https://wiki.metacubex.one/config/inbound/listeners/vless/) · [Mihomo REALITY 兼容性说明](https://wiki.metacubex.one/config/proxies/tls/#reality-opts)

## 2. 下载并校验服务端

以下命令在 VPS 的 Bash 中运行。先用 `sudo -i` 进入管理员 Shell。安装文件放在磁盘上的私有临时目录。小内存机器的 `/run` 容量有限，同时存放下载包和解包文件时容易写满。下面的文件名和摘要对应这两个 Linux x86-64 发布产物。[Mihomo v1.19.34](https://github.com/MetaCubeX/mihomo/releases/tag/v1.19.34) · [Hysteria2 v2.14.0](https://github.com/HyNetworks/hysteria/releases/tag/app/v2.14.0)

```bash
apt-get update
apt-get install -y ca-certificates curl gzip openssl iproute2 kmod
umask 077
work=$(mktemp -d /var/tmp/vps-proxy.XXXXXXXX)
cd "$work" || exit 1

mihomo_asset=mihomo-linux-amd64-compatible-v1.19.34.gz
hy2_asset=hysteria-linux-amd64
curl -fL "https://github.com/MetaCubeX/mihomo/releases/download/v1.19.34/$mihomo_asset" -o "$mihomo_asset"
curl -fL "https://github.com/HyNetworks/hysteria/releases/download/app/v2.14.0/$hy2_asset" -o "$hy2_asset"

if sha256sum --check --strict <<'SHA256'
2763f5b414527f7baf6dc57e3f82f3ab561eedf34bfd7c2f2cde1f7e592efe06  mihomo-linux-amd64-compatible-v1.19.34.gz
fc25edff9948708cb00a4ff01f3bccde677660aca050133bb1ad46c6860362d2  hysteria-linux-amd64
SHA256
then
  gzip -dc "$mihomo_asset" > mihomo-vps &&
    install -m 0755 mihomo-vps /usr/local/bin/mihomo-vps &&
    install -m 0755 "$hy2_asset" /usr/local/bin/hysteria-vps
fi

/usr/local/bin/mihomo-vps -v
/usr/local/bin/hysteria-vps version
```

两项校验都应显示 `OK`，版本命令应能正常运行。换成其他版本或架构时，使用对应官方发行文件和 SHA-256。后面的命令继续在同一个管理员 Shell 中运行。

## 3. 配置 VLESS + REALITY

从 VPS 上验证计划使用的 REALITY 目标。下面以 `www.bing.com` 为例，预期结果是协商 TLS 1.3 和 HTTP/2，且证书和主机名校验通过。选择其他目标时，服务端目标、服务端允许的 SNI 和客户端 `servername` 要同时对应。

```bash
openssl s_client -connect www.bing.com:443 -servername www.bing.com \
  -verify_hostname www.bing.com -verify_return_error -tls1_3 -alpn h2 </dev/null

install -d -m 0700 /etc/vps-proxy
cat /proc/sys/kernel/random/uuid
/usr/local/bin/mihomo-vps generate reality-keypair
openssl rand -hex 8
```

将输出的 UUID、REALITY 私钥和 Short ID 填到 `/etc/vps-proxy/vless.yaml`。客户端填写同一个 UUID、同一个 Short ID 和生成的 REALITY 公钥。把服务器私钥保存在服务端的受限目录内。

```yaml
mode: rule
log-level: warning
ipv6: false
listeners:
  - name: vps-vless
    type: vless
    listen: 0.0.0.0
    port: 443
    users:
      - username: personal
        uuid: "<VLESS_UUID>"
        flow: xtls-rprx-vision
    reality-config:
      dest: www.bing.com:443
      private-key: "<REALITY_PRIVATE_KEY>"
      short-id:
        - "<REALITY_SHORT_ID>"
      server-names:
        - www.bing.com
rules:
  - MATCH,DIRECT
```

## 4. 配置 Hysteria2 和证书

Hysteria2 通过 QUIC 在 UDP 上运行。只有公网 IP 时，可以生成自签的服务端叶证书，以指定的名称作为 TLS SNI，再用 SHA-256 指纹绑定客户端。`hy2.example.invalid` 只作为证书和握手中的名称，客户端的 `server` 填 VPS 公网地址。若改用自己的受信任域名证书，按该证书的域名和续期流程调整客户端。[Hysteria2 服务端配置](https://v2.hysteria.network/docs/advanced/Full-Server-Config/#tls) · [Mihomo TLS 指纹校验](https://wiki.metacubex.one/config/proxies/tls/#fingerprint)

```bash
# 把示例 IP 换成自己的 VPS 公网 IPv4
vps_ip=203.0.113.10
hy2_name=hy2.example.invalid

openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 \
  -noenc -sha256 -days 730 -subj "/CN=$hy2_name" \
  -addext "subjectAltName=DNS:$hy2_name,IP:$vps_ip" \
  -addext 'basicConstraints=critical,CA:FALSE' \
  -addext 'keyUsage=critical,digitalSignature' \
  -addext 'extendedKeyUsage=serverAuth' \
  -keyout /etc/vps-proxy/hy2.key -out /etc/vps-proxy/hy2.crt

openssl rand -hex 32
openssl x509 -in /etc/vps-proxy/hy2.crt -outform DER | sha256sum
openssl x509 -in /etc/vps-proxy/hy2.crt -noout -enddate
```

把随机口令填到 `/etc/vps-proxy/hy2.yaml` 和客户端 Hysteria2 节点。`sha256sum` 输出的第一列是客户端 `fingerprint` 所需的 64 位十六进制摘要。下面的证书路径由后续 systemd 单元提供。换证时重新计算指纹，同步给使用该证书的客户端。

```yaml
listen: 0.0.0.0:443
tls:
  cert: /run/credentials/vps-hy2.service/hy2.crt
  key: /run/credentials/vps-hy2.service/hy2.key
  sniGuard: strict
auth:
  type: password
  password: "<HY2_PASS>"
congestion:
  type: bbr
  bbrProfile: standard
```

## 5. 配置 systemd 并启动

将两个单元文件分别保存到 `/etc/systemd/system/vps-vless.service` 和 `/etc/systemd/system/vps-hy2.service`。`DynamicUser=yes` 让两项服务以各自的低权限身份运行。`LoadCredential` 在服务启动时交付配置与证书，`CAP_NET_BIND_SERVICE` 允许服务绑定 443。[systemd.exec 中的运行身份与凭据选项](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html)

```ini
[Unit]
Description=VPS VLESS with REALITY
Wants=network-online.target
After=network-online.target

[Service]
Type=exec
DynamicUser=yes
StateDirectory=vps-vless
LoadCredential=vless.yaml:/etc/vps-proxy/vless.yaml
ExecStart=/usr/local/bin/mihomo-vps -d /var/lib/vps-vless -f ${CREDENTIALS_DIRECTORY}/vless.yaml
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
Restart=on-failure
RestartSec=3s

[Install]
WantedBy=multi-user.target
```

```ini
[Unit]
Description=VPS Hysteria2
Wants=network-online.target
After=network-online.target

[Service]
Type=exec
DynamicUser=yes
LoadCredential=hy2.yaml:/etc/vps-proxy/hy2.yaml
LoadCredential=hy2.crt:/etc/vps-proxy/hy2.crt
LoadCredential=hy2.key:/etc/vps-proxy/hy2.key
ExecStart=/usr/local/bin/hysteria-vps server -c ${CREDENTIALS_DIRECTORY}/hy2.yaml
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
Restart=on-failure
RestartSec=3s

[Install]
WantedBy=multi-user.target
```

检查文件权限、配置语法和单元文件，再启动服务。

```bash
chmod 600 /etc/vps-proxy/{vless.yaml,hy2.yaml,hy2.crt,hy2.key}
/usr/local/bin/mihomo-vps -t -d "$work" -f /etc/vps-proxy/vless.yaml
systemd-analyze verify /etc/systemd/system/vps-{vless,hy2}.service

systemctl daemon-reload
systemctl enable --now vps-vless.service vps-hy2.service
systemctl is-active vps-vless.service vps-hy2.service
systemctl is-enabled vps-vless.service vps-hy2.service
ss -lntup 'sport = :443'
```

两项服务都应显示 `active` 和 `enabled`。预期 Mihomo 监听 TCP 443，Hysteria2 监听 UDP 443。如果服务未就绪，先用 `journalctl -u vps-hy2 -n 40 --no-pager` 或对应的 VLESS 单元查看报错。换证后重启 Hysteria2 服务，让 systemd 重新读取凭据文件。

## 6. 按线路条件调优

在支持 TCP BBR 的内核上，可以启用 BBR，并提高 QUIC 使用的套接字收发缓冲上限。先记录当前值。`modprobe tcp_bbr` 成功且 BBR 出现在可用算法列表之后，再写入持久配置。以下 16 MiB 是本次实测的内核上限，已有更高上限时可以保留原值。Hysteria2 使用自身的 QUIC 拥塞控制，并由第 4 节的 `congestion` 字段设置。[Hysteria2 性能文档](https://v2.hysteria.network/docs/advanced/Performance/#system-buffer-sizes)

```bash
sysctl net.ipv4.tcp_congestion_control net.core.rmem_max net.core.wmem_max
modprobe tcp_bbr
sysctl net.ipv4.tcp_available_congestion_control
```

```bash
printf 'tcp_bbr\n' > /etc/modules-load.d/vps-proxy.conf
cat > /etc/sysctl.d/99-vps-proxy.conf <<'SYSCTL'
net.ipv4.tcp_congestion_control = bbr
net.core.rmem_max = 16777216
net.core.wmem_max = 16777216
SYSCTL

sysctl -p /etc/sysctl.d/99-vps-proxy.conf
ss -tin state established '( sport = :443 )'
```

在 VLESS 正在传输时，`ss -tin` 可以显示新建 TCP 连接实际使用的算法。跨运营商路由由上游选择。排查卡顿时，可以分别观测本机到 VPS 的基础往返时延，以及通过每个节点访问同一 HTTPS 地址时的成功率和首字节时间。

## 7. 导入独立的 FlClash 配置

将以下内容保存为 YAML。填入 VPS 地址和从前面步骤取到的客户端参数，再通过 FlClash 的文件导入入口加载。`VPS Auto` 按健康检查结果优先选择 Hysteria2，其不可达时选择 VLESS。`VPS` 组也提供两条单独的手动选项。独立配置把进入该配置的代理流量统一交给 `VPS`。已有分流配置可以采用下一节的增量方式。[Mihomo Hysteria2 节点字段](https://wiki.metacubex.one/config/proxies/hysteria2/) · [Mihomo 自动回退组](https://wiki.metacubex.one/config/proxy-groups/fallback/)

```yaml
mixed-port: 7890
allow-lan: false
mode: rule
proxies:
  - name: VPS Hysteria2
    type: hysteria2
    server: 203.0.113.10
    port: 443
    password: "<HY2_PASS>"
    udp: true
    sni: hy2.example.invalid
    skip-cert-verify: false
    fingerprint: "<HY2_CERT_SHA256>"
  - name: VPS VLESS
    type: vless
    server: 203.0.113.10
    port: 443
    uuid: "<VLESS_UUID>"
    network: tcp
    tls: true
    udp: true
    packet-encoding: xudp
    flow: xtls-rprx-vision
    servername: www.bing.com
    client-fingerprint: chrome
    reality-opts:
      public-key: "<REALITY_PUBLIC_KEY>"
      short-id: "<REALITY_SHORT_ID>"
proxy-groups:
  - name: VPS
    type: select
    proxies: [VPS Auto, VPS Hysteria2, VPS VLESS]
  - name: VPS Auto
    type: fallback
    url: https://www.gstatic.com/generate_204
    expected-status: 204
    interval: 120
    lazy: false
    proxies: [VPS Hysteria2, VPS VLESS]
rules:
  - MATCH,VPS
```

## 8. 把两个节点加进现用分流

沿用现有覆写脚本时，先备份正在用的脚本。从 `AI-Zoro` 之类的服务器专属名称改为 `AI-Exit` 时，需要把脚本中对该组名的引用一并替换。常见引用包括下表这些位置。若 AI DNS 和规则下载原先跟随手动选择，改名后也应指向同一个组。保留原脚本已有的 DNS 选项和规则顺序。

| 位置 | 使用新组名的示例 |
| --- | --- |
| AI 策略组定义及其他组中的引用 | `AI-Exit` |
| AI 流量规则 | `RULE-SET,AI-Global,AI-Exit` |
| AI 规则提供器的 `proxy` 字段 | `AI-Exit` |
| 跟随节点选择的 DoH 服务器 | `https://1.1.1.1/dns-query#AI-Exit&disable-ipv6=true` |

将下方代码贴到现用脚本的 `main(config)` 最后一次 `return config` 前。两个节点对象对应上面的 YAML。把 `existingNodeNames` 里的示例名称换成你的原有自建节点名，`visibleIn` 则填界面两个策略组的准确名称。两条新节点会排在最后一条匹配的旧自建节点之后。如果组里没有匹配的旧自建节点，新节点会排在末尾。重复加载会按节点名更新，原节点和其他选项的相对顺序会保留。

```javascript
{
  const addedNodes = [
    {
      name: "VPS Hysteria2",
      type: "hysteria2",
      server: "203.0.113.10",
      port: 443,
      password: "<HY2_PASS>",
      udp: true,
      sni: "hy2.example.invalid",
      "skip-cert-verify": false,
      fingerprint: "<HY2_CERT_SHA256>"
    },
    {
      name: "VPS VLESS",
      type: "vless",
      server: "203.0.113.10",
      port: 443,
      uuid: "<VLESS_UUID>",
      network: "tcp",
      tls: true,
      udp: true,
      "packet-encoding": "xudp",
      flow: "xtls-rprx-vision",
      servername: "www.bing.com",
      "client-fingerprint": "chrome",
      "reality-opts": {
        "public-key": "<REALITY_PUBLIC_KEY>",
        "short-id": "<REALITY_SHORT_ID>"
      }
    }
  ];

  const addedNames = addedNodes.map(node => node.name);
  const addedNameSet = new Set(addedNames);
  const existingNodeNames = new Set(["Old VPS VLESS", "Old VPS HY2"]);
  const visibleIn = new Set(["AI-Exit", "🚀 节点选择"]);

  config.proxies = (config.proxies || [])
    .filter(node => node && !addedNameSet.has(node.name));
  config.proxies.push(...addedNodes);

  for (const group of config["proxy-groups"] || []) {
    if (!group || group.type !== "select" || !visibleIn.has(group.name) ||
        !Array.isArray(group.proxies)) continue;

    const options = group.proxies.filter(name => !addedNameSet.has(name));
    let insertion = options.length;
    for (let i = options.length - 1; i >= 0; i--) {
      if (existingNodeNames.has(options[i])) {
        insertion = i + 1;
        break;
      }
    }
    options.splice(insertion, 0, ...addedNames);
    group.proxies = options;
  }
}
```

启用覆写后，打开 `AI-Exit` 和「节点选择」检查显示及顺序。`select` 是手动选择，适合需要固定出口的应用。切换后，可以在 FlClash 的连接详情确认实际使用的策略组和节点。

## 9. 验证两条线路和自动回退

从实际使用的客户端网络分别选中 Hysteria2 和 VLESS。以下命令在 Windows PowerShell 运行，`7890` 换成客户端实际混合代理端口。第一条核对出站 IP，第二条检查 HTTPS 探测并输出状态码和首字节时间。

```powershell
curl.exe --proxy socks5h://127.0.0.1:7890 --max-time 15 https://www.cloudflare.com/cdn-cgi/trace

curl.exe --proxy socks5h://127.0.0.1:7890 --max-time 15 -sS -o NUL -w "HTTP=%{http_code} TTFB=%{time_starttransfer}s\n" https://www.gstatic.com/generate_204
```

一次 Windows Mihomo 短测中，两个节点的 `ip=` 都显示为同一 VPS。下表的首字节时间包含客户端代理握手、VPS 出站和目标端响应。它适合比较同一客户端、同一时段的结果。

| 节点 | 端口 | HTTP 204 探测 | 首字节时间中位数 |
| --- | --- | --- | --- |
| Hysteria2 | 443/UDP | 7/7 成功 | 403 ms |
| VLESS + REALITY | 443/TCP | 7/7 成功 | 871 ms |

排错可以按以下顺序进行。

1. 两条线路都失败时，先核对端口映射、服务状态和客户端连接地址。
2. 只有 Hysteria2 失败时，检查服务商安全组与本机防火墙的 UDP 规则，再核对 SNI、证书指纹和认证口令。
3. 只有 VLESS 失败时，比对 UUID、公钥、Short ID 和 SNI，检查时钟同步，以及 VPS 到 REALITY 目标的握手。
4. 测试自动回退时，在临时测试副本中让 Hysteria2 的指纹校验失败，再观察 `VPS Auto` 的健康检查和实际出口。实测中错误指纹被拒绝，自动组成功切到 VLESS。测试完成后切回正常配置。
