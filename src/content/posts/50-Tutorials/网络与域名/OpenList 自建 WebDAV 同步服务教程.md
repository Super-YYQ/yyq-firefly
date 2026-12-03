---
title: OpenList 自建 WebDAV 同步服务：选型、部署与维护
aliases:
  - OpenList WebDAV 教程
  - 自建 WebDAV 同步服务
tags:
  - OpenList
  - WebDAV
  - Docker
  - Cloudflare Tunnel
  - 备份
updated: 2026-11-04T00:00:00.000Z
category: 网络与服务器
published: 2026-10-23T00:00:00.000Z
draft: false
---
<span id="openlist-自建-webdav-同步服务选型部署与维护"></span>

用 OpenList 在一台已有的云服务器上提供公网 HTTPS 的 WebDAV 服务，文件保存在服务器本地磁盘，为支持 WebDAV 的应用提供个人配置同步、备份与恢复存储，例如 FlClash、Magpie 及同类工具。应用是否自动同步、如何处理冲突，仍由各应用自身决定。

适用环境：一台 Linux 服务器（本文在 ARM64 环境验证）、Docker Engine 与 Compose 插件、Python 3、一个已托管在 Cloudflare 的域名，以及一个可用的 Cloudflare Tunnel 连接器。文中以 OpenList 4.2.7 作为验证版本，其他版本以官方文档为准。

下文出现的 `example.com`、`cloud-host`、`app-a`、`/opt/services/openlist/` 等均为示例值，请替换为自己的实际配置；它们不是已经部署、可直接连接的真实环境。

相关笔记：[[Cloudflare-Tunnel-SSH-Windows与KeePassXC使用教程]]、[[Debian SSH 密钥登录排障与安全加固]]。

## 1. 需求与选型

目标是在已有云服务器上提供可通过公网 HTTPS 访问的 WebDAV 服务，文件直接存储在服务器本地磁盘，电脑和手机无需安装 Cloudflare 客户端。

| 方案 | 主要优势 | 管理成本与取舍 | 适合用途 |
| --- | --- | --- | --- |
| rclone serve webdav | 能直接把本地目录或远端存储提供为 WebDAV，命令行部署直接 | 用户、路径和服务管理主要通过命令行或配置完成 | 需求固定，希望只运行一个文件接口 |
| OpenList | 中文网页管理，支持本地目录、用户权限和 WebDAV | 需要维护网页入口、账号和版本 | 个人多应用同步，并希望随时在网页里查看和管理文件 |
| SFTPGo | 多用户、配额、细粒度权限和多协议能力完整 | 配置项更多，管理复杂度随需求增加 | 多人使用，需要严格配额或综合文件服务 |

这里选择 **OpenList + 服务器本地存储**，主要考虑网页管理和后续扩展便利。资源占用会受并发、文件大小、缓存和功能配置影响，不将三者的“低、中、高”作为固定性能排名。[rclone 功能文档](https://rclone.org/commands/rclone_serve_webdav/)、[SFTPGo 功能文档](https://docs.sftpgo.com/latest/features/)

OpenList 是文件服务与管理入口，本身不附赠云存储容量。如果仍把某个第三方网盘作为后端，该网盘的流量与容量规则依然生效。本方案后端使用本地目录。

## 2. 架构与访问方式

```mermaid
flowchart TB
    A[浏览器 / WebDAV 应用] -->|普通 HTTPS| B[Cloudflare 公网域名]
    B -->|Tunnel| C[服务器上的 cloudflared]
    C -->|共享 Docker 网络| D[OpenList]
    D --> E[应用数据库与配置]
    D --> F[本地文件目录]
    D --> G[删除回收目录]
    H[每日备份任务] --> E
    H --> F
    H --> I[受限备份目录]
```

| 项目 | 示例 |
| --- | --- |
| 网站入口 | `https://dav.example.com/` |
| WebDAV 根地址 | `https://dav.example.com/dav/` |
| Tunnel 上游服务 | `http://openlist:5244` |
| 宿主机管理监听 | `127.0.0.1:5244`，仅回环 |
| 应用与数据目录 | `/opt/services/openlist/` |
| 专用 Docker 网络 | `webdav-net` |

`cloudflared` 运行在服务器上。对于这里发布的 HTTP/HTTPS 应用，终端直接使用浏览器或应用内置 WebDAV 功能即可，无需安装 cloudflared 或 WARP。非 HTTP 协议有不同的客户端要求，不能直接照搬这一结论。[Cloudflare 协议说明](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/routing-to-tunnel/protocols/)

这里沿用 Tunnel 的出站连接方式，无需为 OpenList 新增源站公网入站端口，也无需开放源站 80/443。

## 3. 部署前准备

准备一台已有的 Linux 服务器，安装 Docker Engine、Docker Compose 插件和 Python 3，并具备以下条件：

- 一个托管在 Cloudflare 的域名。
- 一个可用的 Cloudflare Tunnel 连接器；已有连接器可以复用。
- 可用于初始配置和维护的管理通道。
- 足够的实际磁盘空间，除同步文件外还要容纳回收目录和多份备份。

在服务器 Bash 中检查：

```bash
uname -m
df -h /
free -h
sudo docker version
sudo docker compose version
python3 --version
```

本文验证的服务器属于 ARM64 环境，选镜像时要核对是否支持 `arm64`；其他平台按实际架构选择。云平台的“已分配磁盘额度”和操作系统的“磁盘已用空间”是不同指标，不能混为一谈。

本文记录的是已完成部署所用的方案，并给出可复用的人工操作示例；不代表这些命令已在每一种新环境中重新执行验证。

## 4. 建立目录与容器

### 4.1 目录结构

```text
/opt/services/openlist/
├── compose.yaml
├── .env                     # 镜像版本配置
├── data/                    # 数据库与程序配置
├── storage/                 # 整体挂载为 /srv/storage
│   ├── files/               # OpenList 本地存储的根目录
│   │   ├── app-a/
│   │   ├── app-b/
│   │   └── shared/
│   └── recycle/             # 不作为普通用户的存储根目录
├── backup.py
└── backups/                 # root 受限的备份归档
```

创建示例目录：

```bash
sudo install -d -m 0750 /opt/services/openlist
sudo install -d -o 1001 -g 1001 -m 0700 \
  /opt/services/openlist/data \
  /opt/services/openlist/storage \
  /opt/services/openlist/storage/files \
  /opt/services/openlist/storage/files/app-a \
  /opt/services/openlist/storage/files/app-b \
  /opt/services/openlist/storage/files/shared \
  /opt/services/openlist/storage/recycle
sudo install -d -m 0700 /opt/services/openlist/backups
```

本文使用 UID/GID `1001:1001`。OpenList 官方镜像在 4.1.0 之后的版本中调整了运行用户机制，宿主机挂载目录需要与选定用户匹配；升级时应核对对应版本说明，不能一律照抄旧的 `PUID`、`PGID` 配置。[官方 Docker 文档](https://openlistteam.github.io/OpenList-Docs/guide/installation/docker)

### 4.2 固定镜像版本

通过 `sudoedit /opt/services/openlist/.env` 写入：

```dotenv
OPENLIST_IMAGE=openlistteam/openlist:v4.2.7
```

这是本次验证版本的示例，不表示以后部署时必须长期停留在这一版本。更新前先备份并阅读官方发布说明；生产环境可进一步将镜像固定为审核过的 digest，避免标签变化。

```bash
sudo docker pull openlistteam/openlist:v4.2.7
sudo docker image inspect openlistteam/openlist:v4.2.7 \
  --format '{{.Architecture}} {{json .RepoDigests}}'
```

确认架构和来源后，可将 `.env` 的值改为对应的 `openlistteam/openlist@sha256:...`。镜像摘要是公开的内容校验标识，不是登录凭据。

### 4.3 Docker Compose

创建专用网络。若同名网络已存在，先确认用途，再决定是否复用：

```bash
sudo docker network inspect webdav-net >/dev/null 2>&1 ||
  sudo docker network create webdav-net
```

通过 `sudoedit /opt/services/openlist/compose.yaml` 写入：

```yaml
services:
  openlist:
    image: ${OPENLIST_IMAGE:?Set OPENLIST_IMAGE in .env}
    container_name: openlist
    user: "1001:1001"
    restart: unless-stopped
    environment:
      TZ: Asia/Shanghai
      UMASK: "077"
      RUN_ARIA2: "false"
    volumes:
      - ./data:/opt/openlist/data
      - ./storage:/srv/storage
    ports:
      - "127.0.0.1:5244:5244"
    networks:
      - webdav
    mem_limit: 512m
    cpus: 1.0
    pids_limit: 256
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "3"
    healthcheck:
      test: ["CMD", "wget", "-q", "-O", "/dev/null", "http://127.0.0.1:5244/ping"]
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 30s

networks:
  webdav:
    external: true
    name: webdav-net
```

这些资源上限是个人配置同步的起始配置，按实际负载调整。健康检查示例适用于验证时包含 `wget` 的官方镜像，切换镜像变体时需重新核对。

验证并启动：

```bash
sudo docker compose -f /opt/services/openlist/compose.yaml config --quiet
sudo docker compose -f /opt/services/openlist/compose.yaml up -d
sudo docker compose -f /opt/services/openlist/compose.yaml ps
curl --fail http://127.0.0.1:5244/ping
```

最后一条应返回 `pong`。此时先完成初始化，再发布公网域名。

## 5. 初始化、本地存储与账号

### 5.1 先完成管理员初始化

可通过已有的安全管理通道访问源站。若管理 SSH 支持端口转发，可在本地终端使用以下示例；`cloud-host` 是自己的 SSH 主机别名：

```bash
ssh -N -L 15244:127.0.0.1:5244 cloud-host
```

然后在本地浏览器打开 `http://127.0.0.1:15244/`，按当前版本的首次设置流程创建管理员。其他版本的初始化方式以官方文档为准。

为管理员设置独立强密码并保存到密码管理器。普通应用使用后续创建的普通账号。检查并禁用不需要的匿名/游客访问，然后测试匿名文件列表和 WebDAV 请求是否被拒绝。

### 5.2 添加 Local 本地存储

在管理后台新增存储，按以下示例配置：

| 配置项 | 示例值 |
| --- | --- |
| 驱动 | Local / 本地存储 |
| 挂载路径 | `/` |
| 根文件夹路径 | `/srv/storage/files` |
| WebDAV 下载策略 | 本机代理 / 原生代理，避免跳转到其他存储入口 |
| 显示隐藏文件 | 按应用需要启用 |
| 创建目录权限 | `700` |
| 回收站路径 | `/srv/storage/recycle` |
| 缩略图、目录大小统计 | 配置同步通常可关闭 |

这里填的是**容器内路径**。宿主机路径 `/opt/services/openlist/storage/files` 通过 Compose 挂载后，对应容器内的 `/srv/storage/files`。

**关键：文件与回收目录共用一个父目录挂载。** 不要把 `files` 和 `recycle` 拆成两个 bind mount。本次实际遇到过跨挂载移动失败，表现为 WebDAV 删除返回 405；改成 `./storage:/srv/storage` 后删除与回收正常。

### 5.3 为每个场景建立普通用户

| 示例账号 | 用户基本路径 | 用途 |
| --- | --- | --- |
| `app-a` | `/app-a` | 第一种应用场景 |
| `app-b` | `/app-b` | 第二种应用场景 |
| `shared` | `/shared` | 允许共用存储的其他个人应用 |

普通同步用户按需要授予：

- WebDAV 读取、WebDAV 管理。
- 上传/创建目录、重命名、移动、复制、删除。
- 需要同步隐藏文件时，授予相应查看权限。

“WebDAV 管理”不能代替具体文件操作权限。缺少后者时，可能出现连接正常但上传、改名或删除失败的情况。[OpenList WebDAV 权限说明](https://openlistteam.github.io/OpenList-Docs/guide/advanced/webdav)

### 5.4 理解基本路径与 WebDAV 地址

用户的基本路径定义了该账号能访问的目录根。

| 用户基本路径 | 客户端填写地址 | 客户端看到的根目录 |
| --- | --- | --- |
| `/app-a` | `https://dav.example.com/dav/` | 实际的 `/app-a` |
| `/app-b` | `https://dav.example.com/dav/` | 实际的 `/app-b` |
| `/shared` | `https://dav.example.com/dav/tool-c/` | 实际的 `/shared/tool-c` |

已经把账号限制到 `/app-a` 时，通常只填写 `/dav/`，不再追加 `/app-a`。否则可能访问到该账号根目录下的另一个同名子目录。

## 6. 接入公网 HTTPS

### 6.1 将连接器接入同一网络

如果 `cloudflared` 也运行在 Docker 中，将它与 OpenList 连接到同一个专用网络。对已有连接器，先备份原 Compose，再在对应服务网络中添加新网络，保留其他网络、命令、镜像和受限令牌文件。

以下仅表示需要**合并进原配置**的片段，不是可替换现有连接器的完整配置：

```yaml
services:
  cloudflared:
    networks:
      - webdav
      # 原有其他网络继续保留

networks:
  webdav:
    external: true
    name: webdav-net
```

若需立即在线附加网络，可在核对实际容器名称后执行示例命令：

```bash
sudo docker network connect webdav-net tunnel-connector
```

`tunnel-connector` 是示例容器名。在线附加网络的同时仍需更新 Compose，确保将来重建连接器后网络配置继续生效。若管理 SSH 也依赖该连接器，重启前要考虑管理通道可能中断。

尚无 Tunnel 的环境，可按[官方创建流程](https://developers.cloudflare.com/tunnel/get-started/)在服务器安装连接器。令牌只写入受限秘密文件或相应的秘密管理机制，不写入公开教程、截图或仓库。

### 6.2 添加已发布应用路由

在 Cloudflare 控制台进入 Tunnel 的路由设置，新增“已发布应用程序”：

| 项目 | 示例值 |
| --- | --- |
| 子域名 | `dav` |
| 域名 | `example.com` |
| 路径 | 留空，代理整个站点 |
| 服务 URL | `http://openlist:5244` |

发布后核对对应 DNS 路由。控制台通常会为所选域名自动创建指向该 Tunnel 的 CNAME 记录。[官方路由说明](https://developers.cloudflare.com/tunnel/concepts/routing/)

在 Docker 容器内，`localhost` 指向该容器本身。连接器应通过 `openlist:5244` 访问同一网络中的 OpenList；这里不能把连接器里的 `localhost:5244` 当成宿主机或另一个容器。

该配置把公网 HTTPS 请求经 Tunnel 转发到容器网络内的 HTTP 服务。公网发布后，网页和 WebDAV 都使用正常 HTTPS，并保留证书校验。

### 6.3 只为同步域名绕过缓存

为同步域名创建 Cache Rule：

```text
规则名称：OpenList WebDAV - bypass cache
匹配表达式：(http.host eq "dav.example.com")
操作：绕过缓存
```

规则只匹配这个服务域名。实际验收时，还应覆盖同名 ZIP 文件后立即读取，确认得到新内容；仅看到上传成功不够。

同步接口应能直接接受标准 WebDAV 认证。不要让 `/dav/` 请求必须先完成浏览器验证码或交互式身份提供商登录，除非对应应用明确支持该流程。本文使用 OpenList 自身账号认证。

### 6.4 Cloudflare 上传限制

本文验证时（2026-10-23），Cloudflare Free/Pro 的最大上传请求体为 **100MB**，站点设置可能更低。它是**单次 HTTP 请求**的限制，不是服务器磁盘容量，也不是每月累计额度。[官方限制](https://developers.cloudflare.com/cache/concepts/default-cache-behavior/#upload-limits)

普通 WebDAV 客户端如果一次 PUT 上传完整备份，就会受这一上限约束。客户端是否分片以及服务端是否支持对应分片协议，必须实际确认；换一个 WebDAV 服务软件不会自动取消入口限制。

## 7. 在应用里配置同步

以 `app-a` 账号为例：

| 项目 | 填写内容 |
| --- | --- |
| WebDAV URL | `https://dav.example.com/dav/` |
| 用户名 | `app-a` |
| 密码 | 自己为该用户设置的密码 |

如果客户端分开填写主机和路径，则主机为 `dav.example.com`，协议为 HTTPS，端口为 443，路径为 `/dav/`。不同客户端字段格式可能不同，应以其连接测试和实际恢复结果为准。

同一应用需要同步的多台设备使用同一场景账号。先在一台设备做备份，再在另一台设备测试恢复；确认完整可用后再迁移日常同步。WebDAV 只提供文件读写，自动同步周期、覆盖规则和冲突处理仍由应用决定。

## 8. 以后新增同步场景

### 推荐方式：新目录 + 新普通账号

例如新增一个 `notes` 场景：

1. 管理员在网站根目录创建 `/notes` 文件夹。
2. 管理后台创建普通用户 `notes`，设置独立密码。
3. 将基本路径设为 `/notes`，授予需要的 WebDAV 与文件操作权限。
4. 在应用中填写 `https://dav.example.com/dav/` 和 `notes` 的账号密码。

这些操作不需要重新部署容器、增加域名或开放端口。下文的备份脚本遍历整个 `storage/files`，新目录会自动纳入后续备份。

### 简便方式：复用公共同步账号的子目录

在 `/shared` 下创建 `/shared/tool-c`，客户端使用 `shared` 账号和：

```text
https://dav.example.com/dav/tool-c/
```

这种方式配置较少，但共用账号的应用都可能访问该账号下的其他目录。需要独立权限或单独更换凭据时，优先使用独立账号。

新增或修改的密码要同步记录到自己的密码管理器。手动生成的本地凭据说明文件通常不会自动跟随后台变更。

## 9. 每日备份

同步、回收站、历史备份是三个不同用途：同步可能传播覆盖和误删；回收目录帮助找回删除项；历史备份用于恢复先前某一天的配置和文件。

本方案采用每天一次、保留最近 7 个日期归档的策略，并在备份前检查至少 10GiB 的磁盘余量。备份包括 SQLite 一致性副本、OpenList 配置、Compose 和实际同步文件；回收目录不重复打包。

### 9.1 通用备份脚本

将下列示例保存为 `/opt/services/openlist/backup.py`，文件所有者为 root，权限 `700`。脚本使用 Python 标准库，默认数据库路径对应本文验证配置；修改数据库后端或路径时需相应调整。

```python
#!/usr/bin/python3
import datetime
import os
from pathlib import Path
import shutil
import sqlite3
import tarfile
import uuid

os.umask(0o077)
root = Path(__file__).resolve().parent
destination = root / "backups"
destination.mkdir(mode=0o700, exist_ok=True)
assert destination.resolve().is_relative_to(root)
files = root / "storage" / "files"
database = root / "data" / "data.db"
assert database.is_file(), "Check the configured SQLite database path"

total = sum(
    path.stat().st_size
    for path in files.rglob("*")
    if path.is_file() and not path.is_symlink()
)
if shutil.disk_usage(root).free < total + 10 * 1024**3:
    raise SystemExit("Backup skipped: less than required disk headroom")

zone = datetime.timezone(datetime.timedelta(hours=8))
day = datetime.datetime.now(zone).strftime("%Y%m%d")
archive = destination / f"openlist-{day}.tar.gz"
temporary = destination / f".openlist-{uuid.uuid4().hex}.tar.gz"
snapshot = destination / f".sqlite-{uuid.uuid4().hex}.db"

try:
    with sqlite3.connect(database.as_uri() + "?mode=ro", uri=True) as source:
        with sqlite3.connect(snapshot) as target:
            source.backup(target)

    with tarfile.open(temporary, "w:gz", compresslevel=3) as bundle:
        bundle.add(snapshot, arcname="data/data.db")
        bundle.add(root / "data" / "config.json", arcname="data/config.json")
        bundle.add(root / "compose.yaml", arcname="compose.yaml")
        bundle.add(files, arcname="storage/files")
        # Optional local configuration or separately maintained credentials.
        for name in (".env", "credentials.json"):
            if (root / name).is_file():
                bundle.add(root / name, arcname=name)

    temporary.chmod(0o600)
    os.replace(temporary, archive)
    previous = sorted(destination.glob("openlist-????????.tar.gz"), reverse=True)
    for old in previous[7:]:
        assert old.resolve().parent == destination.resolve()
        old.unlink()
    print("OpenList backup complete")
finally:
    for path in (snapshot, temporary):
        if path.exists():
            assert path.resolve().parent == destination.resolve()
            path.unlink()
```

```bash
sudo chown root:root /opt/services/openlist/backup.py
sudo chmod 0700 /opt/services/openlist/backup.py
sudo python3 /opt/services/openlist/backup.py
```

数据库通过 SQLite backup 接口取得一致性副本，文件目录打包不等同于整个磁盘的原子快照。若某个应用要求多文件严格一致，应在备份窗口暂停写入或使用该应用自己的备份功能。

### 9.2 systemd 定时任务

保存 `/etc/systemd/system/openlist-backup.service`：

```ini
[Unit]
Description=OpenList local backup
RequiresMountsFor=/opt/services/openlist

[Service]
Type=oneshot
ExecStart=/usr/bin/python3 /opt/services/openlist/backup.py
User=root
UMask=0077
Nice=10
IOSchedulingClass=idle
```

保存 `/etc/systemd/system/openlist-backup.timer`。以下时间为通用示例，可按维护计划调整：

```ini
[Unit]
Description=Daily OpenList backup

[Timer]
OnCalendar=*-*-* 03:00:00 Asia/Shanghai
RandomizedDelaySec=10m
Persistent=true

[Install]
WantedBy=timers.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now openlist-backup.timer
sudo systemctl list-timers openlist-backup.timer
sudo journalctl -u openlist-backup.service --no-pager -n 30
```

归档可能包含文件内容、数据库密码哈希和程序认证密钥，应按敏感文件保护。服务器同盘备份无法覆盖实例或磁盘丢失，需要另行保存独立设备副本。回收目录也需要定期检查容量；本示例不自动清空回收目录。

## 10. 恢复与升级

### 恢复单个误删文件

管理员通过管理通道检查 `storage/recycle` 中对应场景的目录，将需要的项目恢复到正确的 `storage/files/<场景>/` 下。恢复前检查目标是否已有同名文件，并保留现有版本。回收目录不保存每次覆盖之前的历史版本。

### 从每日归档恢复

1. 选择自己生成并妥善保存的可信归档，先查看归档目录与日期。
2. 将归档解压到单独的恢复检查目录，先核对内容。
3. 暂停备份定时器和相关客户端写入，停止 OpenList 容器。
4. 将当前数据库目录和需要替换的文件目录另行保留，确保可回退。
5. 恢复数据库、配置和实际文件；不要把旧的 SQLite WAL/SHM 残留混入恢复后的数据库目录。
6. 恢复挂载目录的 `1001:1001` 所有权，核对 Compose、镜像版本和域名配置后启动。
7. 重新测试登录、目录隔离、上传、下载、覆盖和恢复，再恢复客户端写入与备份定时器。

### 升级原则

- 升级前完成一次可验证的备份，记录当前镜像版本或 digest。
- 阅读官方发布说明，重点检查目录权限、数据库格式和配置迁移变化。
- 更新固定镜像版本，运行 Compose 配置检查，再更新 OpenList 容器。
- 重跑关键 WebDAV 操作与应用恢复测试。升级涉及数据库迁移时，回退可能需要同时恢复旧数据库与旧镜像。

## 11. 验收方法

至少检查以下项目，不把“网页能打开”当作整个同步链路已验证：

| 验收项 | 预期 |
| --- | --- |
| 网站 HTTPS | 证书验证通过，可打开登录页 |
| 匿名 WebDAV / 文件列表 | 拒绝访问 |
| 正确账号 PROPFIND | 返回 207，能读取目录 |
| MKCOL、PUT、GET | 能建目录、上传与下载 |
| 同路径覆盖 | 再次下载时立即得到新内容 |
| MOVE、跨目录 COPY | 操作成功，文件内容一致 |
| DELETE | 删除成功，可按设置在回收目录找回 |
| 中文与隐藏文件 | 按客户端需要可正常同步 |
| 账号隔离 | 不同账号下的同名文件内容彼此独立 |
| 应用恢复 | 在实际应用或另一台设备中恢复成功 |
| 自动备份 | 定时器启用，已生成可读取的归档 |

以下命令使用普通 HTTPS，`--user app-a` 会提示输入密码，避免将密码直接写入命令历史。使用自己创建的测试文件操作，不对现有业务文件试删。

```bash
curl --user app-a -X PROPFIND -H "Depth: 1" \
  https://dav.example.com/dav/

printf 'version-one\n' > dav-test.txt
curl --fail-with-body --user app-a --upload-file dav-test.txt \
  https://dav.example.com/dav/kb-check.txt

curl --fail-with-body --user app-a \
  https://dav.example.com/dav/kb-check.txt

printf 'version-two\n' > dav-test.txt
curl --fail-with-body --user app-a --upload-file dav-test.txt \
  https://dav.example.com/dav/kb-check.txt

curl --fail-with-body --user app-a \
  https://dav.example.com/dav/kb-check.txt

curl --fail-with-body --user app-a -X DELETE \
  https://dav.example.com/dav/kb-check.txt
```

Windows 本地测试可使用 `curl.exe`，注意使用对应终端的换行与文件写入语法；上面的多行示例是 Bash。

本次实际部署已验证：公网 HTTPS、匿名访问拒绝、三个普通账号目录隔离，以及列目录、建目录、上传、下载、覆盖、移动、保留文件名的跨目录复制、删除和中文文件名。还验证了 ZIP 路径覆盖后的即时读取。具体应用内的同步与恢复，仍需使用相应应用版本单独确认。

## 12. 常见问题

| 现象 | 检查方向 |
| --- | --- |
| 连接正常但上传、改名或删除失败 | 同时检查 WebDAV 管理权限和具体文件操作权限 |
| 上传目录找不到，或出现重复目录 | 检查用户基本路径，避免在 `/dav/` 后重复追加账号根目录 |
| 删除返回 405 | 检查回收目录与文件目录是否被拆成不同 bind mount，以及文件系统权限 |
| COPY 同时改名失败 | 验证版本不支持这一组合；先保留文件名跨目录复制，再单独重命名 |
| 上传成功却下载到旧文件 | 检查该域名缓存规则、客户端缓存和实际请求路径 |
| 413 Payload Too Large | 检查入口单请求上传上限和客户端是否支持适配的分片方式 |
| Tunnel 返回 502 | 检查连接器与 OpenList 的共享网络、容器名、5244 端口及上游协议 |
| 网页能打开，应用却收到登录网页或重定向 | 检查是否叠加了交互式认证或质询，核对 `/dav/` 路径和下载策略 |
| 容器启动时报目录不可写 | 检查 UID/GID 和挂载目录权限，核对镜像版本的用户机制 |
| 用 HEAD 检查首页得到 405 | 再验证正常 GET 与实际 WebDAV 方法；首页 HEAD 的结果不等于整个服务不可用 |
| Python TLS 验证失败而系统客户端正常 | 检查各运行时的 CA 与证书链；可用系统证书库客户端交叉核对，不使用跳过证书校验作为日常修复 |
| 手动修改密码后凭据记录不一致 | 在密码管理器更新记录；静态说明文件不会自动同步后台变更 |

## 13. 日常维护清单

```bash
sudo docker compose -f /opt/services/openlist/compose.yaml ps
sudo docker stats openlist --no-stream
df -h /
sudo systemctl is-enabled openlist-backup.timer
sudo systemctl is-active openlist-backup.timer
```

定期检查实际文件、回收目录、备份和容器日志占用；抽样验证恢复，并跟进官方版本变更。HTTPS 保护传输，应用是否加密备份内容、如何处理同步冲突，需要在客户端侧另行确认。

## 14. 官方参考

- [OpenList 项目与发布版本](https://github.com/OpenListTeam/OpenList/releases)
- [OpenList Docker 安装](https://openlistteam.github.io/OpenList-Docs/guide/installation/docker)
- [OpenList WebDAV 配置与权限](https://openlistteam.github.io/OpenList-Docs/guide/advanced/webdav)
- [Cloudflare Tunnel 创建与发布](https://developers.cloudflare.com/tunnel/get-started/)
- [Cloudflare Tunnel 路由原理](https://developers.cloudflare.com/tunnel/concepts/routing/)
- [Cloudflare 已发布应用的协议](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/routing-to-tunnel/protocols/)
- [Cloudflare 上传限制](https://developers.cloudflare.com/cache/concepts/default-cache-behavior/#upload-limits)
- [rclone serve webdav](https://rclone.org/commands/rclone_serve_webdav/)
- [SFTPGo 功能说明](https://docs.sftpgo.com/latest/features/)
