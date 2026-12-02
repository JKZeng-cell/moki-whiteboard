# 白板数据位置 / Whiteboard data location

自 0.1.8-r12 客户端起提供。设置入口：**设置 → 数据与素材 → 白板数据位置**。

1. 选择空文件夹，点击“保存新位置”。当前会话继续写入原数据目录。
2. 点击“保存全部白板并重启迁移”，或稍后正常重启客户端。关闭窗口仅收起到托盘时不会开始迁移。
3. 启动时复制数据库和内置素材，检查数据库完整性、记录数及文件 SHA-256，成功后切换位置。

迁移范围包括白板、页面、历史版本、缩略图、共享配置、素材缓存以及指向内置素材的引用。外部关联文件保持原路径。素材缓存也会切换到新数据目录下的 `resources`；仍可单独调整素材缓存路径。

原目录保留。路径重叠、程序目录、已有文件、空间不足、文件校验失败等情况会终止迁移，并继续使用原位置。可在设置中取消迁移或重选空文件夹。迁移完成后新磁盘不可用时，客户端会报告错误，不会自动创建空白数据库或使用旧副本替代。

迁移期间暂停 Agent 操作；完成后从 MCP 设置重新复制 stdio 配置并重连 Agent。已经运行的独立 MCP 进程不会自动改用新数据库。浏览器偏好、托盘 / 自启动设置与用于定位数据库的 `data-location.json` 仍保存在客户端用户配置目录。

网页版和连接外部服务的客户端不提供本地数据迁移。通过 `MOKI_WHITEBOARD_DATA` 指定数据库时，位置由启动配置管理，设置界面只读。

## English

Available in desktop package revision 0.1.8-r12 and later. Open **Settings → Data and materials → Whiteboard data location**, choose an empty folder, and save the destination. Restart after saving all whiteboard windows to copy and verify the database and managed assets before switching locations. The original data is retained. Failed migrations keep the original location active; unavailable custom data drives produce an error rather than a fresh empty database.

Managed media, histories, thumbnails, sharing settings and internal file references move together. External files stay in place. Pause agent writes during migration and reconnect stdio MCP clients using the updated configuration afterward. Existing standalone MCP processes do not automatically switch databases. Browser preferences and desktop startup settings remain in the application profile. Migration is disabled when an external server or `MOKI_WHITEBOARD_DATA` override controls storage.
