# Linux shell：命令面与镜像组装

> `sh` 的 unkernel 后端在 **Alpine 3.24（aarch64）** 上运行：基础镜像 3.9 MB，
> 构建时交叉安装 bash 与 GNU 工具，总镜像 **9.5 MB**。just-bash 的 81 个命令全部
> 有对应实现，且与 just-bash 的 47 条差分语料逐字节一致。

## 1. 运行形态

| 维度 | 现状 |
| --- | --- |
| 宿主 | 扩展级唯一的 **offscreen document**，内核跑在它内部的 worker（`transport: messages`）；面板与选项页通过 `lumo:vm` 端口调用 |
| 共享 | 所有窗口、侧边栏与多开面板共享同一个 Linux 实例（同一份文件、进程与 page cache） |
| 文件系统 | 现有 IndexedDB 文件库挂载到 `/home/lumo`（`$HOME`）；`/tmp` bind 到库的 `tmp/`；`/` 是机器自身的根，不是文件库 |
| 网络 | guest 不挂载网络设备（只有 `lo`，无默认路由）；`curl`/`wget`/`node`/`mcp` 由宿主实现 |
| curl `-o` | `-o file` 时 body（含 `-i` 的响应头、`-I` 只写头）进入文件，stdout 只有 `-w` 的输出；`-o /dev/null`、`-o /dev/stdout`、`-o /dev/stderr` 按设备处理 |
| 并发 | 全局串行 exec：归属、缓存与会话标签因此确定；一个窗口的长脚本会让其它窗口排队 |
| 回退 | 未选择 `unkernel`、或平台缺少 offscreen / JSPI 时，完全走 just-bash |

## 2. 为什么是 Alpine + GNU 叠加

第一版走的是相反的路：下载 unkernel 的 Debian 13 镜像（74 MiB），再删掉 63 MiB
（apt 缓存、编辑器、字体、文档、TLS/网络库），得到 41 MiB。但 unkernel 的**默认**
发行版是 Alpine，其官方镜像只有 3.9 MB，而且已经带好了启动所需的
`kw-init`、`user` 账号（免密 `doas`/`sudo`）与 `kwroot` 布局。

于是把顺序倒过来：**以 Alpine 为基础，安装脚本真正需要的几个包**。实测（同一台机器、
真实内核启动、同一套 47 条差分语料）：

| 变体 | 内容 | 镜像 | 解出 | 差分 |
| --- | --- | ---: | ---: | ---: |
| 旧：Debian + 裁剪 | GNU 全家桶 | 42.97 MB | 119 MB | 0 |
| Alpine-A | + bash/coreutils/grep/sed/find/diff/gawk/jq/rg | 9.80 MB | 23 MB | 0 |
| **Alpine-C（当前）** | 再去掉 bash 的 loadable builtins 与文档 | **9.53 MB** | 20 MB | **0** |
| Alpine-E | 只加 bash/jq/rg/diffutils，其余 busybox | 4.89 MB | 9.7 MB | 0 |

E 的体积更小，但 47 条语料覆盖不到 busybox 的边界：29 条 GNU 选项探针里，E 有 7 条
静默失败或语义不同，C 全部通过。

| 探针 | busybox（E） | GNU（C） |
| --- | --- | --- |
| `grep -P '\\d'` | `unrecognized option: P` | ok |
| `grep -r --include='*.txt'` | `unrecognized option: include` | ok |
| `grep -r --exclude-dir=…` | `unrecognized option: exclude-dir` | ok |
| `find -printf '%s\\n'` | `unrecognized: -printf` | ok |
| `ls -l --time-style=long-iso` | `unrecognized option: time-style` | ok |
| `du --max-depth=0` | `unrecognized option: max-depth` | ok |
| `join` | `command not found` | ok |
| `split --numeric-suffixes=1` | 静默无输出 | ok |
| `timeout 1 sleep 5` | exit 143 | exit 124 |

“静默”是决定性的一条：模型写的脚本里 `grep --include`、`find -printf`、`ls
--time-style` 都不罕见，失败要么变成空结果、要么变成一段难以归因的 stderr。多花
4.4 MB 换 GNU 语义，比省下来更值。

`timeout` 的差别单独说：脚本整体的执行期限由**宿主**的计时器实现（`runner.ts`，
超时返回 124 并写入 `bash: script exceeded its execution deadline`），不依赖 guest 的
`timeout(1)`；后者只是镜像里可用的一条普通命令。

## 3. 与 just-bash 的逐项覆盖

just-bash 浏览器构建暴露 81 个命令（`getCommandNames()`）。

| 来源 | 数量 | 命令 |
| --- | ---: | --- |
| 镜像原生（GNU 叠加） | 69 | `bash sh cat ls cp mv rm mkdir rmdir ln chmod touch stat dd df du echo printf seq sort uniq head tail cut paste join comm tr fold expand unexpand nl od split tee wc yes true false pwd basename dirname readlink realpath mktemp date sleep timeout env printenv hostname uname whoami id which grep egrep fgrep sed awk find xargs diff cmp tar gzip gunzip zcat base64 md5sum sha1sum sha256sum clear …` |
| 宿主命令（`/run/kw/bin`） | 5 | `file`、`column`、`tree`、`html-to-markdown`、`strings` |
| 镜像包（Alpine `jq`/`ripgrep`） | 2 | `jq`（1.8.2）、`rg`（15.1.0） |
| bash 内建 | 5 | `alias unalias history time help` |

宿主命令的路径空间是**库**（与 just-bash 的 VFS 同语义）：`file notes.md`、`file /notes.md`
都可用，而 `file /etc/hostname` 报 ENOENT —— guest 的 `/etc` 不属于库。这不是缺口，是与
just-bash 一致的行为；镜像里的命令才看得到 guest 的真实 `/etc`。

宿主命令的**绝对路径参数按 guest 视角解释**：`curl -o ~/out.txt`（guest 的 bash 展开成
`/home/lumo/out.txt`）与 `node /home/lumo/s.js` 都落在库的 `out.txt`、`s.js`，因为桥在
`resolvePath` 里把 guest 的 root（`/home/lumo`）投影到库根 —— 相当于 `chroot`，而不是改写
argv。相对路径不做投影（`file home/lumo/x` 仍是那个库路径），`/tmp` 因为绑定挂载在两侧同名，
`/skills` 在 guest 里已指向 `$HOME/skills`，都无需特例。

这条投影在 `resolvePath` 里对**所有**调用生效，因此库内真实存在的 `home/lumo/**` 路径无法通过
这个视图访问（取舍：脚本里 `~/x` 远比库内的 `home/lumo/x` 常见）。受它影响的调用面是
`zip`、`mcp --output`、`node` 的 `fs.*`、`curl -O`、`mv`/`cp` 的目的地；改动 `toStorageArg`
时需要逐条回归。

`/dev/null` 与 `/dev/zero` 是 VFS 的**写入黑洞**，两个层次都放行：`libraryView` 把对它们的写
当作"丢弃"（不置脏、不落库），`curl -o /dev/null` 额外在 CLI 层短路，因为 `-w` 输出与 body
的分离是 curl 的参数语义，不是路径语义。

Lumo 额外提供的命令（不在 just-bash 81 个里）：`curl`、`wget`、`node`、`mcp`、`yq`、
`zip` 由宿主实现；`tar`、`unzip`、`iconv` 用镜像原生。

`history`（非交互 shell 无历史）与 `time`/`help`（bash 关键字/内建）的语义与真实 bash
一致，不再单独实现。

## 4. 包清单与理由

`scripts/vendor/unkernel.pins.json` 的 `alpine.packages` 就是规格说明：

| 包 | 为什么在 |
| --- | --- |
| `bash` | 脚本由 `bash` 执行（`runner.ts`）；busybox 的 `ash` 不支持数组、`<<<`、`[[ ]]` 的完整语义 |
| `coreutils` | `stat -c`、`wc` 列宽、`sort -h`/`-V`、`split --numeric-suffixes`、`join`、`od -An -tu1` 等；也是差分语料里 `uniq`/`wc` 唯一需要 allowlist 的来源（GNU 与 JS 的列宽不同） |
| `grep` | `-P`、`--include`、`--exclude-dir`、`-A/-B/-C` |
| `sed` | `-i[SUFFIX]`、`-E`、GNU 扩展语法 |
| `findutils` | `-printf`、`-newer`、`-exec {} +` |
| `diffutils` | `diff` 的默认 normal 格式（busybox 输出 unified） |
| `gawk` | POSIX awk 之外的 `ENVIRON`、`asort`、多行记录；busybox awk 缺这些 |
| `jq` | just-bash 有 `jq`；Alpine 的 musl 版本取代了旧的 `/opt/tools/jq`（glibc 静态二进制在 musl 上无法运行） |
| `ripgrep` | 同上，取代 `/opt/tools/rg` |

`alpine.remove` 是安装后的裁剪：

- `usr/lib/bash` —— bash 的 loadable builtins（`enable -f`），2.7 MB，脚本不用；
- `usr/share/man`、`usr/share/doc` —— 没有 `man` 可读；
- `usr/lib/ossl-modules`、`usr/lib/engines-3` —— `libcrypto` 的可选 provider/engine。

**刻意保留**：`apk` 二进制与 `/lib/apk/db`（约 0.5 MB）。Alpine 的包管理器是
`apk info` / `apk list --installed` 的来源，一个 `dpkg -l` 式的“机器上装了什么”
才对模型有意义。它同时带来 `libssl`/`libcrypto`（`coreutils` 的 `sha*sum` 本来就需要
`libcrypto`，所以这笔开销不算重复）。

## 5. 镜像组装（`scripts/vendor/unkernel-image.mjs`）

`npm run vendor:unkernel` 会拉到 `public/unkernel/`（都不入库）：

1. 按 `pins.files` 校验并缓存三个输入：`alpine.erofs`（unkernel 发行资产）、
   `apk-tools-static`（x86-64）、`alpine-keys`。
2. `fsck.erofs --extract` 解开基础镜像。
3. `apk.static --root <rootfs> --arch aarch64 --initdb --no-scripts --no-cache
   --keys-dir <keys>/usr/share/apk/keys -X main -X community add <清单>`。
   - 这是**交叉安装**：x86-64 的 apk 解析 aarch64 包并解包，不需要 qemu，也不需要 root。
   - 签名校验用 pin 的 `alpine-keys` 包里的公钥（apk v3 放在 `usr/share/apk/keys`，
     不是 `etc/apk/keys`），所以从不传 `--allow-untrusted`。
   - `--no-scripts` 跳过 post-install：它们是 aarch64 的，本机无法执行。当前清单
     都不需要（集成测试会启动并逐项验证）。**需要 post-install 的包（例如
     `ncurses-terminfo-base` 会跑 `tic`）不能直接加入清单**，必须单独处理。
   - `--usermode` 让整个构建不需要 root；所有权在打包时由 `--all-root` 恢复。
4. 按 `alpine.remove` 删除路径。
5. `mkfs.erofs -zzstd,9 -L kwroot --all-root -T 0` 打包（`kwroot` 是 unkernel 挂载
   根文件系统用的标签）。

输出**不是字节可复现**的：同一个 Alpine 发行版里的仓库会继续更新。因此不 pin 输出
哈希，而是把解析出的每个包版本与输出哈希写进 `public/unkernel/version.json`；被 pin 的
是输入（基础镜像、apk-tools、keys）与包清单。

改动面：`boot.ts` 的 `IMAGE_NAME` 同时是 OPFS 缓存键，换镜像名会重新拷贝一次，并删除
上一个镜像文件（`STALE_IMAGES`），否则旧的 41 MB Debian 镜像会永久占着存储。

## 6. 硬边界与残余风险

- **硬边界**：`createKernel()` 不传 `net`，guest 只有 `lo`、没有默认路由。任何
  二进制都无法联网；这不是靠命令过滤实现的。
- **策略层**：PATH 上的 host command（`apk` 为查询转发、其余包管理器直接拒绝）、
  绝对路径 stub（`/sbin/apk` 被移走并换成拒绝脚本，真实二进制在 `.lumo-real`，
  查询经它转发）、`curl`/`wget` 符号链接，用于防止误用、避免 11 秒 DNS 卡顿，并让
  报错可读。`apk` 的查询子命令是**白名单**（`info`/`list`/`search`/`policy`/`stats`/
  `version`/`dot`/`audit`），新出现的写子命令默认被拒绝。
- **不是 root 安全边界**：guest 内是 root，理论上可以把 `*.lumo-real` 改回来；
  但仍然没有网络设备，装包/联网不会成功。要防 root 篡改，需要非 root 运行、
  只读 bind mount 等更强隔离，属于后续设计。
- **musl 与 glibc 的残余差异**：`LC_ALL`/locale 行为、部分错误信息文本与 Debian 不同；
  47 条差分语料与 29 条探针已覆盖命令输出，未覆盖 locale 相关的排序/格式化。
- **`setsid` 的差别**：busybox 的 `setsid` 没有 `-w`，Alpine 把带 `-w` 的 util-linux
  版本放在 6 MB 的 `util-linux-misc` 里。`runner.ts` 因此用
  `setsid bash <script> & wait $!`（busybox `setsid` 是 exec 而不是 fork，`$!` 就是
  脚本自己的 pid），新 session 与退出码语义不变。

## 7. 能力边界

- guest 无网络、无包管理器；`python3`、`sqlite3`、`xan` 与 just-bash 一致地不提供。
- 文件库不支持符号链接与硬链接；`/` 不是文件库，`$HOME` 才是。
- 依赖 JSPI：Chrome/Edge 137+ 可用；Firefox / Safari 未达标时设置项隐藏，`sh` 继续走 just-bash。
- 设置项仅在**编程式工具**开启时出现（`sh` 只存在于该模式）；关闭编程式工具不会重置已选引擎。
