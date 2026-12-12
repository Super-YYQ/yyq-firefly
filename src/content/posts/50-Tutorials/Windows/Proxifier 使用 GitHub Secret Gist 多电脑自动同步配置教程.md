---
title: Proxifier 使用 GitHub Secret Gist 多电脑自动同步配置教程
aliases:
  - Proxifier 多电脑同步
  - Proxifier Gist 自动同步
  - Proxifier Profile Auto Update 教程
tags:
  - Proxifier
  - Windows
  - GitHub
  - 多设备同步
  - 网络代理
category: 系统与效率
updated: 2026-12-12T00:00:00.000Z
published: 2026-12-12T00:00:00.000Z
draft: false
---
<span id="proxifier-使用-github-secret-gist-多电脑自动同步配置教程"></span>

目标：通过 Proxifier 内置的「配置文件自动更新（Profile Auto Update）」配合 GitHub Secret Gist，在一处维护 `.ppx` 配置文件，并在多台电脑启动 Proxifier 或手动点击更新时自动同步最新代理与分流规则。

适用环境与前置条件：

- Windows 端 Proxifier v4（下文同时给出中文与英文界面菜单名称；macOS 原理相同，但默认配置目录和进程名规则不同）。
- 拥有一个 GitHub 账号，并具备访问 `gist.github.com` 与 `gist.githubusercontent.com` 的网络条件。
- 各台电脑使用的本地代理监听端口保持一致（例如均使用 `127.0.0.1:7890`）。

> [!note] 脱敏与示例说明
> 下文出现的 `<username>`、`<gist_id>`、`<commit_hash>`、`127.0.0.1:7890` 与 `Default.ppx` 均为示例或占位符，实际操作时请替换为自己的账号、Gist 地址与本机代理端口。

相关笔记：[[Codex Claude 软件级代理设置教程]]、[[ChatGPT Windows 升级后 Proxifier 网络异常排查]]、[[Proxifier与Codex浏览器控制-原理与排错]]、[[Tampermonkey多电脑同步指南]]。

---

## 1. 方案原理与选型

Proxifier 的核心网络配置（代理服务器、分流规则、DNS 解析设置等）全部保存在 XML 格式的 `.ppx` 配置文件中。在 Windows Proxifier v4 中，可通过菜单 `文件(F) → 管理配置文件...`（`File → Manage Profiles...`）查看实际配置目录，默认路径为 `%AppData%\Proxifier4\Profiles\`。多台电脑同步 Proxifier 配置的本质，就是统一同步这份 `.ppx` 文件。

### 1.1 常见多机同步方案对比

| 方案 | 核心机制 | 主要优点 | 主要局限 | 适用场景 |
| --- | --- | --- | --- | --- |
| 云盘目录 + 目录联接 | `Profiles` 目录 `mklink /J` 到网盘 | 双向自动同步，配置简单 | 无版本历史，同时修改易冲突 | 个人多台同系统电脑 |
| 私有 Git 仓库 + 软链接 | `.ppx` 纳入私有仓库并做目录链接 | 可看 diff、可回滚、严格私有 | 需手动或脚本执行 `pull` / `push` | 熟悉 Git、需版本管理 |
| Profile Auto Update + Secret Gist | Proxifier 启动时拉取 Gist Raw 直链 | 原生支持、不改本地目录、多机自动拉取 | 单向分发，且 Raw 链接非强鉴权 | 一处维护、多机自动同步 |

### 1.2 为什么选 Secret Gist 而不是 GitHub Private 仓库直链

Proxifier 的「配置文件自动更新」只支持填写一条普通的 HTTP/HTTPS 直链，**不支持自定义 HTTP 请求头（如 `Authorization`）**。而 GitHub Private 私有仓库网页端复制的带临时 `?token=...` 参数的链接会在几天后过期，长期有效的 Personal Access Token（PAT）又必须放在请求头中认证，因此**无法把私有仓库的 Raw 地址直接填进 Proxifier**。

对于个人使用，GitHub **Secret Gist** 是更轻量的折中方案：

- **不公开索引**：不会出现在个人公开主页列表或搜索引擎结果中，只有拿到随机长 URL 才能访问。
- **支持固定最新地址**：去掉 Raw URL 中的 commit 哈希后，即可始终拉取最新修订版本。
- **网页端随时编辑**：在浏览器中修改并保存即可生效，无需额外维护服务器。

> [!warning] Secret Gist 的安全边界
> Secret Gist 属于「隐藏链接（Unlisted）」，**不是带权限校验的私有存储**——任何拿到完整 URL 的人都可以读取内容。
>
> 上传前务必检查并清理明文代理密码、公司内网域名、内网 IP 或敏感服务器凭据；如果配置必须严格私有，建议改用「GitHub Private 仓库 + Cloudflare Worker 反代（在 Worker 环境变量中保存只读 PAT 注入请求头）」或私有 Git 仓库方案。

### 1.3 整体同步流程

```mermaid
flowchart LR
    A["主力机导出并脱敏 Default.ppx"] --> B["上传或更新 GitHub Secret Gist"]
    B --> C["去掉 commit 哈希得到固定 Raw 直链"]
    C --> D["各电脑启动 Proxifier 或点击立即更新"]
    D --> E["拉取最新规则并保留本地代理凭据"]
```

---

## 2. 第一步：导出并脱敏配置文件

1. **确认当前激活的配置文件名称**：查看 Proxifier 标题栏、系统托盘菜单或 `文件(F) → 管理配置文件...`，确认当前正在使用的配置名（通常建议使用默认的 `Default`）。
2. **导出配置文件**：点击 `文件(F) → 导出配置文件...`（`File → Export Profile...`），将文件保存为 `Default.ppx`。
3. **处理「配置文件密码加密」弹窗**：导出时 Proxifier 会弹出加密选项窗口，不同模式说明如下：

| 加密模式 | 行为说明 | 跨机同步建议 |
| --- | --- | --- |
| `禁用` | 代理密码以纯文本形式保存 | 勿将含真实密码的文件直接上传 Gist |
| `基本` | 使用 Proxifier 静态密钥加密，任何能用 Proxifier 打开文件的人都能使用密码 | 无密码代理可直接用；有密码需先脱敏 |
| `当前用户帐号` | 绑定当前 Windows 用户凭据加密 | **切勿选择**，同步到其他电脑会解密失败 |
| `配置文件主密码` | 使用自定义主密码加密 | 若必须同步密码，可设统一主密码（加载时需手动输入） |

按你的代理是否需要账号密码分两种情况处理：

- **情况 1：代理没有账号密码**（例如仅转发到本机客户端 `127.0.0.1:7890`）：保持默认的 `基本`，直接点击 `确定` 导出即可。
- **情况 2：代理配置了账号密码**：
  - **推荐做法（日常启动无需弹窗输密码）**：先保持 `基本` 点击 `确定` 导出 `Default.ppx`，再用记事本或 VS Code 打开它，找到 `<ProxyList>` 下对应代理的 `<Authentication enabled="true">` 块，将 `<Username>` 和 `<Password>` 标签内的值清空后再上传；后续在每台电脑开启自动更新时勾选「保留当前用户名和密码」，各台电脑仅需在本地保存一次密码。
  - **备选做法（需要把密码一起加密同步）**：选择 `配置文件主密码`，点击 `设置密码...` 设定统一主密码后再导出；代价是其他电脑启动或重新加载配置时需要交互式输入主密码。

4. **检查并脱敏 XML 内容**：用文本编辑器打开导出的 `Default.ppx`，核对其中不包含真实账号密码、密钥或敏感公司内网地址。如果代理无需认证或已清理凭据，`<ProxyList>` 结构示例如下：

```xml
<ProxyList>
    <Proxy id="100" type="SOCKS5">
        <Address>127.0.0.1</Address>
        <Port>7890</Port>
        <Options>48</Options>
        <Authentication enabled="false">
            <Username></Username>
            <Password></Password>
        </Authentication>
    </Proxy>
</ProxyList>
```

预期结果：得到一份文件名准确为 `Default.ppx`、且不含敏感凭据和内网信息的干净 XML 文件。

---

## 3. 第二步：创建 Secret Gist 并获取固定 Raw 直链

1. 登录 [GitHub Gist](https://gist.github.com/)。
2. **区分上方两个输入框（最易填错的步骤）**：
   - 最顶部的 `Gist description...`：填写简短描述即可（例如 `Proxifier Config`）。
   - 代码编辑框正上方的 `Filename including extension...`：**必须填写 `Default.ppx`**，大小写需与 Proxifier 当前激活的配置文件名完全一致。如果把 `Default.ppx` 误填到顶部描述框而把文件名框留空，GitHub 会自动生成默认文件名 `gistfile1.txt`。
3. 将脱敏后的 `Default.ppx` 全文粘贴进正文编辑区。
4. 点击右下角按钮右侧的下拉箭头，明确选择 **`Create secret gist`**（不要创建成 Public gist）。
5. 创建完成后，点击文件区域右上角的 **`Raw`** 按钮，复制浏览器地址栏中的链接。
6. **删除链接中间的 `<commit_hash>/`**，生成永久指向最新版本的固定直链：

```text
# 原始复制的链接（锁定在当前 commit，后续修改不会同步，不要使用）
https://gist.githubusercontent.com/<username>/<gist_id>/raw/<commit_hash>/Default.ppx

# 删掉 commit 哈希后的固定链接（填进 Proxifier 使用这条）
https://gist.githubusercontent.com/<username>/<gist_id>/raw/Default.ppx
```

7. **无痕窗口验证直链**：在浏览器的无痕/隐私窗口中打开去掉哈希后的链接。
   - **预期结果**：页面直接返回以 `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` 开头的纯文本 XML 内容，且地址以 `/raw/Default.ppx` 结尾。
   - **常见失败处理**：
     - 返回 `404 Not Found`：核对 `<username>`、`<gist_id>` 及 `Default.ppx` 大小写是否拼写一致。
     - 打开的是 GitHub 网页而不是纯文本 XML：说明复制成了 Gist 详情页链接，而不是 `gist.githubusercontent.com` 的 Raw 链接。
     - 链接结尾是 `gistfile1.txt`：回到 Gist 页面点击右上角 `Edit`，将代码框上方写着 `gistfile1.txt` 的文件名输入框改为 `Default.ppx`，点击 `Update secret gist` 保存后重新验证。

---

## 4. 第三步：在每台电脑的 Proxifier 中开启自动更新

在需要同步配置的所有电脑上分别执行一次以下设置：

1. 确认 Proxifier 当前正在使用的配置文件名称为 `Default`（标题栏或右下角托盘菜单可见；如果不是，先通过 `文件(F) → 加载配置文件...` 切换过去）。
2. 打开 `文件(F) → 配置文件自动更新...`（`File → Profile Auto Update...`）。
3. 逐项核对弹窗中的 4 个设置：
   - 勾选 **`启动时从 Web 服务器更新配置文件`**（`Update profile on start from a web server`）。
   - **`URL:`** 填入上一步无痕验证通过的固定 Raw 链接（确保以 `https://` 开头、`/raw/Default.ppx` 结尾）。
   - **`URL 指向`** 改选为 **`单个配置文件`**（`Single profile file`）。注意弹窗默认可能选在「含多个配置文件的文件夹」，指向单个 `.ppx` 直链时必须切换过来。
   - 勾选 **`保留当前用户名和密码`**（`Keep current usernames and passwords`），确保覆盖更新时自动保留本机对应代理服务器（按地址与端口匹配）的本地凭据。
4. 点击 **`立即更新`**（`Update Now`）进行即时测试。
5. 待弹窗提示更新成功且规则列表生效后，点击 **`确定`**（`OK`）保存配置。

预期结果：当前机器立即拉取到 Gist 中的最新规则；之后每次修改并更新 Gist，其他电脑在重启 Proxifier 时会自动拉取更新，也可随时手动点击「立即更新」立即同步。

失败检查点：如果点击「立即更新」提示连接超时、TLS 错误或解析失败，优先检查本机能否直接访问 `gist.githubusercontent.com`，以及浏览器无痕窗口打开该 URL 是否能正常返回完整 XML。

---

## 5. 日常更新与进阶维护

### 5.1 日常网页更新流程

1. 将自己 Secret Gist 的详情页地址加入书签或密码管理器，避免遗忘。
2. 在主力电脑修改 Proxifier 规则并确认运行正常后，导出 `Default.ppx` 并再次检查是否无敏感凭据。
3. 打开 Gist 页面点击 **`Edit`**，用新内容覆盖正文后点击 **`Update secret gist`**。
4. 等待 1~5 分钟让 CDN 缓存刷新，随后在其他电脑重启 Proxifier 或点击 `立即更新`。

### 5.2 可选进阶：用 Git 命令行推送更新到 Gist

每个 GitHub Gist 本质上都是一个独立的 Git 仓库。在 Gist 页面右上角的 `Embed` 下拉框中可切换到 `Clone via HTTPS` 或 `Clone via SSH` 获取仓库地址。如果经常在主力电脑改规则，可以用 Git 在本地管理并 `git push` 更新该 Gist，而其他电脑仍然保持 Proxifier 的原生「配置文件自动更新」自动拉取，两者互不冲突。

---

## 6. 常见问题与避坑

| 现象 | 常见原因 | 处理方式 |
| --- | --- | --- |
| Raw 地址结尾是 `gistfile1.txt` | 创建时把 `Default.ppx` 填进了描述框 | 编辑 Gist，把文件名输入框从 `gistfile1.txt` 改为 `Default.ppx` 后保存 |
| 点「立即更新」成功，但重启软件不自动更新 | 未勾选开机更新、模式错选为文件夹，或远端文件名与本地当前激活的配置名不一致 | 勾选启动更新、模式改选「单个配置文件」，并确保远端文件名与本地激活配置名（如 `Default.ppx`）完全一致 |
| Gist 已更新，但电脑拉到的仍是最初版本 | 复制的 Raw URL 中保留了 `<commit_hash>/` | 删掉 URL 中 `/raw/` 后的 commit 哈希段，改用 `/raw/Default.ppx` |
| 刚保存 Gist 立刻点「立即更新」内容没变 | GitHub Raw 存在约 1~5 分钟 CDN 缓存 | 等待 1~2 分钟后再点击「立即更新」 |
| 启动自动更新超时或连接失败 | Proxifier 为避免死循环，自身更新请求默认不走普通应用代理规则；本地无法直连 `gist.githubusercontent.com` | 开启本地代理客户端的 TUN 模式，或使用绑定自定义域名的 Cloudflare Worker 中转 |
| 同步后部分代理端口或跨系统应用规则不生效 | 各机本地代理端口不一致，或 Windows 与 macOS 进程名不同（如 `.exe` 后缀差异） | 统一各机本地代理监听端口；优先按域名/IP 写规则，必要时在应用规则中用分号写多平台进程名（如 `git.exe; git`） |
| 界面布局、日志、开机自启或自动更新地址没同步 | `.ppx` 只保存代理、规则与 DNS 设置，软件偏好和自动更新 URL 属于本机配置 | 在每台电脑本地单独配置一次软件偏好与自动更新设置 |

---

## 7. 参考链接

- [GitHub Gist](https://gist.github.com/)
- [Proxifier 官方文档](https://www.proxifier.com/docs/)
