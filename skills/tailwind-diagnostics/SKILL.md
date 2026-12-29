---
name: tailwind-diagnostics
description: 在用户要求 Tailwind CSS IntelliSense 全量诊断、排查漏报、修复类名冲突或复扫时使用。普通样式开发、构建报错和其他静态分析不触发。
---

# Tailwind CSS IntelliSense 诊断

先按用户明确指定的路径、任务已绑定的 worktree、本次命令实际工作目录的顺序选择目标。对选中目录用 `git rev-parse --show-toplevel` 获取 Git 根目录，解析符号链接后记录绝对路径、当前分支和 HEAD。用户指定了分支或提交时一并校验。同仓库有多个 worktree 时按选中路径继续；只有目标无法唯一确定、路径失效或实际值与要求不符时才暂停，报告预期值和实际值。路径、分支或 HEAD 变化时先重新确认目标。与 Sonar 联合执行时复用同一份记录，即使两个 worktree 的 Git 元数据与 HEAD 相同。

在选中的 worktree 读取项目约定、Git 状态、锁文件、入口样式、配置和编辑器设置。只对可信项目启动官方 `@tailwindcss/language-server`，它会加载项目配置及插件。复用已安装的工具，以项目要求的 Node.js 版本运行（脚本需 Node.js 22+）。缺失时在仓库外按获准的版本准备依赖，禁止全局安装或修改项目依赖。先确认诊断还是修复，单独扫描时不编辑源码。

## 基线

在项目外建立本次私有临时目录。核对 `TMPDIR`、报告路径及服务器可执行文件。将已确认的 worktree 根目录作为 `$worktree`，扫描目录 `$root` 为该根目录或该 worktree 内的子包绝对路径，能解析到本地 tailwindcss。以下命令将 JSON 写到已确认的外部目录。

```sh
TAILWIND_SERVER="$server" node <skill-directory>/scripts/scan.mjs "$root" --worktree "$worktree" > "$run/before.json"
node <skill-directory>/scripts/scan.mjs "$root" --worktree "$worktree" --check "$run/before.json"
```

- 已绑定目标的任务显式传 `--worktree`，包括从主工作区发起的命令。该参数必须指向实际 Git worktree 根目录，显式传空值会报错并停止。位置参数仍支持扫描根目录及可选的相对配置路径。省略扫描目录时使用绑定的根目录；两者都省略时使用实际工作目录所属的 Git 根目录。按子包扫描时同时传子包与 `--worktree`，脚本核对子包所属 worktree。可用 `--branch`、`--head` 校验具体分支和提交。
- 报告的 `root` 为扫描目录，`worktree`、`branch` 和 `head` 标识源码目标，分离 HEAD 时 `branch` 为 `null`。扫描结束时复核目标。在使用报告前执行 `--check`，核对目标、完整回执和当前扫描目录的内容摘要。扫描时指定了配置路径，校验时也传同一个配置路径。任一项不符时停止使用报告并核对差异。
- 默认查找 PATH 上的 `tailwindcss-language-server`。脚本以 stdio 启动官方服务，结合加载日志核对安装版本、单个项目和探针。自动发现不唯一时，先核对每个包的作用域，再按包运行，可追加一个相对路径指定 v3 配置或 v4 CSS 入口。不要把多个项目强制合并到一个配置。核对项目自定义 prefix、classRegex、语言映射和 lint 规则。脚本使用服务器默认诊断并确保 cssConflict 为 warning，无法等价还原时说明差异。
- 比对 Git 目录中已跟踪及未忽略的未跟踪文件。扫描常用 HTML、样式、JS/TS、JSX/TSX、Vue、Svelte、Astro、MDX 和 PHP 文件，后缀匹配不区分大小写。Git 无法完整列出文件时停止并报告原因。检查实际清单是否遗漏项目模板或依赖的忽略文件。脚本按初始源码内容发送诊断，包内源码、配置和锁文件前后摘要必须一致。包外共享配置、工作区根锁文件及忽略的依赖需另核对前后版本，变化时重扫。脚本按静态快照工作，扫描时避免并发编辑。
- 仅对当前打开的清单文件清空 `tailwindCSS.files.exclude`，防止 `venv/` 等目录中的源码被跳过却收到空回执。项目发现保留默认排除。脚本默认启用语言服务器内部选项 `testMode`，在 0.16.0 中可省去每个文件的 500 毫秒防抖等待。版本不兼容时设置 `TAILWIND_TEST_MODE=0` 省略该选项，按相同流程重扫。
- 先在虚拟 HTML 检查 `block hidden`。无冲突时，从已加载项目的补全结果获取共同前缀（如 `tw-` 或 `tw:`），另开虚拟文件验证带前缀的类名。只有收到 cssConflict 才算探针通过。每次只打开一个文件并按 URI 等待独立回执，再关闭并继续。默认每次等待 15 秒，可按需设置 `TAILWIND_TIMEOUT_MS`。只有 `complete` 且 received 等于 expected 才能按清单报告。clean 代表明确的空数组，missing 代表超时，unattempted 是中断后尚未扫描的文件。unrecognized、探针或协议失败、缺回执、源码漂移均退出 2。列出原因与未验证文件，排除环境问题后重扫，不用缺失回执推算零告警。必要时用 `TAILWIND_DEBUG=1` 将日志留在私有目录。

## 修复与复扫

按规则、文件、行列和触发条件核验，合并同一冲突的成对回执。检查条件分支、动态合并、响应式、主题与状态变体和实际生成 CSS 的优先级。只改用户授权且能保持现有表现的部分，不能按类名书写顺序猜测赢家或通过禁用诊断消警。按风险在真实浏览器比较计算样式、布局、断点、焦点和交互，无法确定视觉意图的部分留待确认。

从已确认的 worktree 或子包显式运行测试和修复。变更前验证 `before.json`，复扫前再次核对已记录的 worktree、分支和 HEAD。用同一命令与配置写入并校验 `after.json`，确认两次扫描各自稳定、差异仅为预期改动。按规则和文件汇总两次原始告警数、已解决、新增、剩余及缺口，另列行为验证和局限。停在本地未提交状态。
