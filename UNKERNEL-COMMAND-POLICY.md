# Linux shell：命令面与镜像裁剪

> just-bash 的 81 个命令全部有对应实现；Debian 里其余的 CLI 按“保留 / 宿主提供 /
> 策略拦截 / 从镜像移除”分类。裁剪只删除**没有保留包依赖**的包，镜像在真实内核里
> 启动并通过 `tests/shell-unkernel.test.ts`。

## 1. 与 just-bash 的逐项覆盖

`just-bash` 浏览器构建暴露 81 个命令（`getCommandNames()`）。unkernel 后端的覆盖：

| 来源 | 数量 | 命令 |
| --- | ---: | --- |
| Debian 原生 | 69 | `bash sh cat ls cp mv rm mkdir rmdir ln chmod touch stat dd df du echo printf seq sort uniq head tail cut paste join comm tr fold expand unexpand nl od split tee wc yes true false pwd basename dirname readlink realpath mktemp date sleep timeout env printenv hostname uname whoami id which grep egrep fgrep sed awk find xargs diff cmp tar gzip gunzip zcat base64 md5sum sha1sum sha256sum clear …` |
| 宿主命令 | 5 | `file`、`column`、`tree`、`html-to-markdown`、`strings` |
| `/opt/tools` 静态二进制 | 2 | `jq`（1.7.1）、`rg`（14.1.1） |
| bash 内建 | 5 | `alias unalias history time help` |

Lumo 额外的命令（不在 just-bash 81 个里）：`curl`、`wget`、`node`、`mcp`、`yq`、
`zip`、`dpkg`（查询）由宿主提供；`tar`、`unzip`、`iconv` 用 Debian 原生。

唯一的“差异”是 `history`（非交互 shell 没有历史）与 `time`/`help`（bash 关键字/内建），
语义与真实 bash 一致，不再单独实现。

## 2. Debian 命令的分类

原始镜像约 437 个命令名；裁剪后约 408 个。分类规则：

### 保留（功能覆盖 + 启动所需）

- 文本/文件/进程：coreutils、grep、sed、mawk、findutils、diffutils、tar、gzip、
  bzip2、xz、unzip、procps、util-linux、bash、ncurses（`clear`/terminfo）。
- 启动/系统：`kw-init` 依赖的 `mount`、`setsid`、`ip`（`/usr/lib/kw/net`）、
  `update-rc.d`/`service`、`ldconfig`、`login`/`passwd`/PAM。
- 查询：`dpkg`（仅查询；host wrapper 禁止 install/remove）。
- 兼容：`/etc/os-release`、`/proc`、`/dev` 由 guest 原生提供。

### 宿主命令（保留能力，但不在镜像里执行）

`curl`、`wget`（浏览器 fetch）、`node`（QuickJS）、`mcp`、`yq`、`zip`、`file`、
`column`、`tree`、`html-to-markdown`、`strings`、`dpkg`（查询）。
`/usr/bin/curl`、`/usr/bin/wget` 在启动时指向 `/run/kw/bin/...`，绝对路径也走宿主封装。

### 策略拦截（即使存在也不可用）

- 包管理：`apt`、`apt-get`、`aptitude`、`apk`、`yum`、`dnf`、`pacman`、`pip`、
  `npm`、`yarn`、`pnpm`、`bun`、`uv`、`gem`、`go`、`cargo` …
- 直连客户端：`ssh`、`scp`、`sftp`、`telnet`、`nc`、`socat`、`rsync`、`ftp`、
  `ping`、`dig`、`nslookup`、`whois` …
- `dpkg` 只允许 `-l/-L/-s` 等查询；`-i/--install/--unpack/--configure/--remove/--purge` 拒绝。

### 从镜像移除（43 个包，63 MiB installed，1010 个文件）

| 组 | 包 |
| --- | --- |
| 包管理 | `apt`、`libapt-pkg7.0`、`curl`、`libcurl4t64`、`wget` |
| 编辑器/终端 | `vim-tiny`、`vim-common`、`tmux` |
| 字体/显示 | `fonts-dejavu-core`、`fonts-dejavu-mono`、`fontconfig`、`fontconfig-config`、`libfontconfig1`、`libfreetype6`、`libpng16-16t64` |
| 权限/脚本 | `sudo`、`perl-base` |
| TLS/网络库 | `openssl`、`openssl-provider-legacy`、`ca-certificates`、`sqv`、`libgnutls30t64`、`libp11-kit0`、`libtasn1-6`、`libhogweed6t64`、`libnettle8t64`、`libidn2-0`、`libnghttp2-14`、`libnghttp3-9`、`libpsl5t64`、`libssh2-1t64`、`librtmp1`、`libsasl2-2`、`libsasl2-modules-db`、`libldap2`、`liblber2`、`libcom-err2`、`libkeyutils1`、`libkrb5-3`、`libk5crypto3`、`libkrb5support0`、`libgssapi-krb5-2`、`libbrotli1`、`libunistring5`、`libffi8` |
| 其他 | `libstdc++6`、`libjemalloc2`、`zstd`（二进制；`libzstd` 保留给 dpkg/tar）、`dbus-bin`、`dbus-daemon`、`libexpat1`、`libapparmor1` |

**依赖保护**：`libssl3`/`libgmp10` 因 coreutils 依赖而保留；`libsqlite3` 因
`liblastlog2`（login/passwd）保留；`libdb` 因 `iproute2`/PAM 保留；`libaudit`/
`libcap-ng` 因 PAM/util-linux 保留。裁剪脚本在删除前检查“是否仍有保留包依赖”，
有依赖就拒绝删除。

## 3. 镜像裁剪方法

`npm run vendor:unkernel:trim`：

1. `fsck.erofs --extract=<tmp> --force --path=/` 解出上游镜像（无需 root）。
2. 读 `var/lib/dpkg/status`，计算可移除包：先移除显式 root 集，再迭代删除
   所有“依赖者都已被移除”的候选库。
3. 按 `var/lib/dpkg/info/<pkg>.list` 删除文件；**共享路径**（仍属于保留包）跳过；
   删除对应 dpkg info/status，使 `dpkg -l` 反映裁剪后的系统。
4. 删除 apt 缓存/lists、文档、字体、man/info 等运行时无用数据。
5. `mkfs.erofs -zzstd,9 -L kwroot --all-root -T 0` 重新打包（zstd，标签 `kwroot`）。

结果：

| | 上游 | 裁剪后 |
| --- | ---: | ---: |
| 根文件系统 | 216 MiB | 119 MiB |
| 镜像 | 77,791,232 B（74.2 MiB） | 42,971,136 B（41.0 MiB） |
| `public/unkernel` 全部资产 | 约 93 MiB | 约 65 MiB |

## 4. 硬边界与残余风险

- **硬边界**：`createKernel()` 不传 `net`，guest 只有 `lo`、没有默认路由。任何
  二进制都无法联网；这不是靠命令过滤实现的。
- **策略层**：PATH 上的 host command、绝对路径 stub、`curl/wget` 符号链接，用于
  防止误用、避免 `apt` 等 11 秒 DNS 卡顿，并让报错可读。
- **不是 root 安全边界**：guest 内是 root，理论上可以把 `*.lumo-real` 改回来；
  但仍然没有网络设备，装包/联网不会成功。要防 root 篡改，需要非 root 运行、
  只读 bind mount 等更强隔离，属于后续设计。
- **可继续裁剪但未做**：`iproute2`（4.2 MiB，启动的 net 脚本可能需要）、
  `passwd`（5.3 MiB，`/etc/passwd` 归属）、`libssl`/`libgmp`（coreutils）、
  `libsqlite3`（lastlog）、`libdb`（ip/PAM）、`libaudit`（PAM）。删除前必须
  重跑启动与集成测试。
