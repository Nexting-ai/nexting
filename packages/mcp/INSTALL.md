# Install Nexting · 安装 Nexting

macOS or Linux · Node.js 22.13+ (22.x) or 24+

解压后在本文件所在的目录打开终端，运行下面的命令。免编译包不需要 Git 或 npm。

Extract the archive, open a terminal in the folder containing this file and run the command below. Git and npm are unnecessary for this package.

```sh
sh install.sh
```

安装器会检查包内文件，为检测到的 Codex 和 Claude Code 注册 Nexting。查看安装结果，在列出的客户端中新开对话。其他客户端按终端给出的命令手动注册。

The installer checks the extracted files and registers Nexting with detected Codex and Claude Code clients. Open a new chat in a listed client. For other clients, use the manual registration command printed by the installer.

## Check the installation · 检查安装

```sh
node ~/.nexting/mcp/nexting-mcp.mjs doctor
```

自检只查看安装文件、注册信息和本地登录迹象。请在要使用的两个工具里分别确认已登录。

This checks files, registrations and local sign-in hints without starting a model. Confirm sign-in in both tools you plan to use.

## Uninstall · 卸载

```sh
sh install.sh --uninstall
```

用相同的客户端配置卸载。保留手动改过的文件和任务历史。

Use the same client profiles. Edited files and task history are kept.
