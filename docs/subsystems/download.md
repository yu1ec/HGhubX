# 下载与合并

## 责任与边界

下载子系统把 `api_play` 的 HLS/MP4 地址落盘为单集 MP4，再用内置 ffmpeg
concat demuxer 合并为整部文件；支持短剧每周更新后的补充合并。
仅标准版；TV 版入口后续单独跟进。播放、线路与凭据仍归
[播放](playback.md) 与 [上游线路](upstream-lines.md)。

## 事实来源

- 后端：[`src-tauri/src/download/mod.rs`](../../src-tauri/src/download/mod.rs) 与
  [`src-tauri/src/download/throttle.rs`](../../src-tauri/src/download/throttle.rs) 的
  `download_ffmpeg`、`download_list`、`download_episodes`、`download_merge`、
  `download_append`、`download_clean_merged`、`download_mark`、`download_delete`、`download_reveal`、
  `download_merge_dir`、`download_set_merge_dir`、`download_pick_merge_dir`、
  `download_tasks`、`download_save_task`、`download_remove_task`、`download_pause`、
  `download_set_episode_concurrency`；
  索引 `app_data_dir()/downloads/index.json`（原子写 tmp + rename）；
  未完成任务 `app_data_dir()/downloads/tasks.json`（同样原子写）；
  覆盖安装保留应用数据目录，不删除已下载文件、未完成任务、观看记录或偏好。
  下载文件只在用户于下载库删除、点「移除」或确认清理已合并单集时清理。设置里的「清理缓存」只清播放内存缓存，不删下载文件。
  播放分片与封面缓存在进程内存中，退出或覆盖安装后需要重新拉取，这与下载文件不是同一份数据。
  合并目录配置 `app_data_dir()/downloads/merge.json`。未设置时合并文件仍写在
  `downloads/<video_id>/`；设置后只改合并成片目录，单集文件与索引位置不变。
- 前端：[`src/features/download/DownloadPanel.tsx`](../../src/features/download/DownloadPanel.tsx)
  （选集面板内）、[`DownloadsPage.tsx`](../../src/features/download/DownloadsPage.tsx)
  （「我的」页下载库）、[`downloadTasks.ts`](../../src/features/download/downloadTasks.ts)
  （进行中、排队中与已暂停的下载/合并任务，以及同时下载上限）、
  [`localPlayback.ts`](../../src/features/download/localPlayback.ts)
  （本地点播地址、详情合成与 `PlayInfo`）；同时任务数在下载库「下载任务」栏调整，合并目录仍在设置「存储」分组，由
  [`MergeDirSettings.tsx`](../../src/features/settings/MergeDirSettings.tsx) 管理；
  `src/shared/api/api.ts` 的 `download*` 封装。
- 本地点播后端：[`src-tauri/src/download/local_media.rs`](../../src-tauri/src/download/local_media.rs)
  解析 `hg-local://download/`、校验索引路径，并按最多 2 MiB 窗口读取本地文件。
- ffmpeg：Tauri `externalBin: bin/ffmpeg`，由 `scripts/fetch-ffmpeg.mjs` 准备
  各平台二进制；`scripts/tauri-before-build.mjs` 与 TV 的 `scripts/build-android-tv.mjs`
  在打包前按目标 triple 拉取。Android 使用 NDK/PIE 预编译包，并同时打入 NDK
  `libc++_shared.so`（该 ffmpeg 动态依赖它，且没有 `$ORIGIN` RUNPATH）。运行时按 `HG_FFMPEG` →
  资源目录 / 可执行文件同目录 → `/proc/self/maps` 中 `libpghugx_lib.so` 或 `base.apk`
  旁的 `lib/<abi>/libffmpeg.so`（安装后 abi 目录为 `arm64`/`arm`）→ `app_data_dir` → `PATH` 查找。
  执行时把二进制所在目录 prepend 到 `LD_LIBRARY_PATH`。Android 必须
  `useLegacyPackaging = true`（`scripts/patch-android-splash.mjs`），安装时才会把
  `libffmpeg.so` 与 `libc++_shared.so` 解压成 `nativeLibraryDir` 下的真实文件；`false` 时库只留在
  APK 内，进程无法 `exec`。`patch-android-splash.mjs` 还会把当前 triple 的 sidecar 覆盖进
  `jniLibs/<abi>/libffmpeg.so`，避免旧文件时间戳导致 Tauri 跳过更新。iOS 沙箱禁止 `fork`/`exec`，不能跑捆绑 CLI，见平台壳限制。

## 运行时路径

1. 下载：按集经源插件 `playback` 解析播放地址（多画质取最高非自动档），
   并登记与播放相同的 `PlayInfo.decrypt`。同一时刻只解析一路播放地址。
   地址含 `.m3u8`/`.m3u`、内联清单
   `hg-inline://playlist/`，或不是 `.mp4`/`.m4v`/`.webm`/`.mov`/`.ogv` 直链时按 HLS 下载。
   HLS 解析主清单取最高分辨率变体；内联清单与内联密钥从播放登记表读取，相对地址按清单
   基准 URL 解析。清单属性从标签后的第一项起解析，因此能读到 `EXT-X-MAP` 的 `URI`
   与 `EXT-X-KEY` 的 `METHOD`。清单与分片先按播放同一套声明做字节变换与解包；分片再做 AES-128-CBC。
   已按 188 字节对齐出现 MPEG-TS 同步字节，或已是 MP4 box 的分片不再做 AES，避免把未加密的初始化段解坏；仅首字节碰巧为 `0x47` 的密文仍要解密。
   fMP4 分片先按文件顺序拼接，在 `ffmpeg -c copy` 封装前对完整拼接文件做一次 CENC 解密；
   MPEG-TS 仍先走 `ffmpeg -f concat -c copy`，失败时再按字节拼接后封装。
   直链 MP4 流式落盘后再按同一计划解密。CENC 是否仍在，只沿 MP4 box 结构查找
   `encv`/`enca`/`sinf`/`senc`，不扫描 `mdat` 样本字节。解密后的单集文件必须是系统播放器
   可打开的明文 MP4；结构上仍带 CENC 或缺少密钥时该集自动重下，最多 4 次，不把密文文件写入索引。
   进度经 `Channel<DownloadProgress>` 上报。HLS 先统计分片数再按已完成分片给出百分比；
   直链 MP4 在有 Content-Length 时按已写字节给出百分比。下载面板与选集网格都显示进度条；
   关闭选集再打开后，该视频若仍有进行中或已暂停任务，进度仍留在选集面板。
   下载/合并任务由前端全局任务表持有，离开剧集后面板卸载也不中断；任务同时写入
   `downloads/tasks.json`。Android 标准版在任务进行期间启动 `dataSync` 前台服务并保持
   WebView 与定时器运行，切到其他应用后下载继续，通知栏显示「正在下载」。桌面端切到其他窗口后进程继续运行。
   iOS 仅声明后台音频模式，HarmonyOS 仅声明 `audioPlayback`，系统会在切走后挂起应用，进行中的下载会中断；
   此为已核实的系统限制。退出应用后任务仍留在下载库，显示为已暂停，不自动续下。
   下载 GET 仍走现有共享 DNS 固定与代理路由。清单、密钥、分片和直链 MP4 按媒体主机限流：
   每主机默认最多 4 路在途下载；播放正在拉取同一主机，或距上次播放取流不足约 2 秒时，不再发起该主机的新下载请求，已在途请求继续完成。
   本地点播 `hg-local://download/` 与预热请求不登记播放主机。
   下载遇到 `429`、`503`，或其他带合法 `Retry-After` 的响应时，按 `Retry-After` 或 1/2/4/8 秒退避后重试当前请求，并保留已落盘分片与直链已写字节。
   插件返回请求过于频繁或明确的会话冲突时，至少等待约 15 秒再解析，同样保留半成品。
   Cloudflare `403` 且带 `cf-mitigated: challenge` 或验证页正文时，不当成限流。
   一次限流后该主机有效并发减半，最低 1；冷却结束且连续成功后再每次加 1，回到上限 4。
   等待限流或给播放让路时，任务仍显示下载中，进度带等待原因，界面分别提示站点限流或正在播放。
   下载过程中单集失败（含解密失败与瞬时网络错误）由任务内自动重试，不把进行中的任务停成「继续下载」。
   用户点「继续下载」或任务自动续下时：已完成且结构上已是明文 MP4 的集跳过；仍带 CENC 结构的已索引文件重新下载。
   HLS 跳过已落盘且已是明文 TS/MP4 的分片；半成品若仍是密文则重新下载该分片。当前流带 CENC 计划时，不复用该集旧分片。
   若清单含 EXT-X-MAP 但半成品目录没有初始化段，则丢弃该集旧分片并重新下载，避免沿用缺初始化段的旧编号。直链 MP4 按已写字节
   Range 续传。续传失败则清除该集半成品并重新下载。点「移除」才删除任务及未完成半成品。
   「我的」页「下载库」列出进行中和已暂停的任务，点任务标题进入该剧在线播放并定位到当前下载集。
2. 合并：`download_merge` 校验全部选中集已下载且未合并。若单集文件结构上仍是
   CENC MP4（升级前下载的旧文件），先按该集播放解密计划原地解密；解密失败则自动重下该集后再合并。各集视频
   编码/分辨率/帧率/时间基与音轨编码/规格都相同时，直接 concat 为
   `标题 (首集-末集).mp4`；否则先把每集画面流拷贝到统一 `90k` 时间基、音轨转成
   AAC-LC 后再 concat，避免后集时间戳错乱、进度条停住或播放器中途退出。
   统一封装的临时文件放在 `downloads/<video_id>/` 下，Android 应用进程不能写系统临时目录。
   写入各集 `mergedInto`。成片默认落在
   `downloads/<video_id>/`；若已配置合并目录，则直接写入该目录。桌面端与 Android
   可弹出系统目录选择，也可在设置「存储」里填写绝对路径后保存。目录必须可写。
   Android 目录选择经注入对象 `__HG_DOWNLOAD__.pickDirectory()` 打开系统树选择器，
   必须在该对象上直接调用，不能把方法拆成局部函数。树 URI 转成主存储路径；
   转不成或不可写则拒绝保存。写入主存储前须已授予存储权限：Android 11+ 为
   所有文件访问，更低版本为写入外部存储；未授予时先打开系统授权页。
   切换合并目录时，把索引里已有的合并成片迁到新目录并改写路径；单集文件仍留在
   `downloads/<video_id>/`。恢复默认时迁回各视频目录。迁移失败则回滚已移动文件，
   目录配置保持原值。
3. 补充合并：仅当最新合并文件仍在磁盘上时，`download_append` 重新 concat。
   若旧合并涉及的各集单集文件都还在，则解密后按单集文件重建，不沿用可能已被
   剥掉加密盒的旧成片；单集文件缺失时才退回「旧成片 + 新集」。拼接规则与普通合并
   相同：流参数一致则 copy，否则先统一时间基和 AAC-LC。成功后删除旧合并文件；
   `download_append` 本身保留单集文件，只有下述一键任务带清理意图时才删除。
   新成片写入当前合并目录。最新合并文件已删除时，面板改为「合并选中」，
   `download_append` 也改走普通合并；对应集的 `mergedInto` 视为失效，可再次合并。
4. 标记：`downloaded` 为纯手动标记（`download_mark`），与文件存在性无关，
   重新下载不清除；`mergedInto` 在对应合并文件仍存在时不可再参与合并。
5. 本地点播：前端只请求 `/seg?u=`，目标为下载索引可解析的 `hg-local://download/ep/{videoId}/{ep}` 或
   `hg-local://download/merged/{videoId}`。`local_media` 只打开索引里登记且仍存在的单集或成片；
   无 Range、`bytes=0-` 或超长区间都只返回最多 2 MiB 窗口，并带 `Accept-Ranges` / `Content-Range`，
   不把整文件读进内存。本地路径不交给前端。Feed 带 `localPlay` 时走 `localPlayback`，跳过 `api.play`、
   `api.video`、标签门、相关推荐、弹幕自动匹配、播放地址过期刷新和下一集预取。
   「已下载」点某一集播该集本地文件，可切到同剧其他已下载集。「已合并」把成片当成一部连续视频，
   详情只有 1 个条目，不按原剧集切换。原生播放器 `/seg` 放行上述合法 `hg-local://` 目标。
6. 下载库：打开覆盖页时读取 `download_list` 与 `download_tasks`。读取前扫描
   `downloads/<video_id>/`：带 `moov` 且无 CENC 的 `ep_<n>.mp4` 若尚未入索引，则补回索引；
   未完成的单集文件或 `parts_<n>` 分片恢复为已暂停任务。覆盖页再次显示、移动端下拉刷新、
   桌面端点刷新，以及下载/合并/标记/删除完成后，都重新读取索引。读取失败显示错误，
   不把失败显示成「暂无下载」，也不把损坏的索引或任务文件写成空。进行中和已暂停的任务不依赖索引，首集尚未完成时也要显示。
   冷启动从 `tasks.json` 恢复任务，状态为已暂停，须用户点「继续下载」。
   标题栏下方固定「下载任务」「已下载」「已合并」三栏切换，标签旁显示数量，一次只显示一栏。
   有任务时默认显示「下载任务」，否则有已下载进「已下载」，否则进「已合并」；用户未手动切栏前随库状态自动切换，手动切栏后保持所选栏。
   三栏各自显示空态；索引尚未读到或读取失败时不显示空态。
   「下载任务」列出下载中、排队中、已暂停和失败待继续的任务。下载中可「暂停」「移除」；暂停后留在本栏，改为「继续」「移除」。
   暂停停在分片或字节边界并保留半成品与已完成单集；排队任务暂停时移出队列。移除删除任务和未完成半成品。
   任务可展开查看等待中、下载中和已完成的集。点任务标题打开该剧在线播放。
   「已下载」列出仍有单集文件、且当前没有下载任务的剧；单集源已自动合并且只剩一集成片时不出现在本栏。条目可展开，点某一集用应用播放器播放该集本地文件，并可切到该剧其他已下载集。
   按钮只留「合并」「删除」。「合并」把尚未并入成片的已下载单集拼成整部文件，成功后保留单集，该剧可同时出现在「已下载」和「已合并」。
   删除只清单集；若还有成片，条目留在「已合并」。
   「已合并」列出有成片的剧。点条目用应用播放器把合并成片当成一部连续视频播放，不按原剧集切换。按钮只留「补充更新并合并」「删除」。
   删除时询问只删除合并文件，或连已下载单集一起删除。只删成片时清掉对应 `mergedInto`，单集回到「已下载」。
7. 补充更新并合并：「已合并」条目点此按钮后，用 `api_video` 读取最新剧集。集号大于当前末集的算新集；
   已有成片时末集取成片内最大集号，已下载但未合并的后续集一并纳入。确认后自动下载缺失的集并按集号升序合并。
   原成片中有单集文件已不在时，本次合并成功后同样清理单集；否则保留。条目 `sourceId` 与当前视频源不一致时拒绝执行，
   `download_episodes` 的 `sourceId` 参数在每集前后核对，途中切源则丢弃该集。
   该操作是同一个全局任务，`tasks.json` 的 `followUp` 记录是否清理、是否依赖原成片和来源视频源。
   下载完成后任务转为 `append`；每一步按最新索引跳过已合并的集，中断后点「继续下载」接着完成。
8. 单集源：该集封装成 MP4 后，若 `api_video` 确认该剧只有一集且尚无成片，自动走 `download_merge` 写入合并目录。
   成功后只出现在「已合并」；失败则留在「已下载」，可手动合并。
9. 同时下载上限：「下载任务」栏顶部下拉可选 1–5 个同时任务，默认 1，存于 `hghubx_download_concurrency_v1`，
   缺失或非法值按 1 处理。每个视频的下载任务占一个名额。同一任务内并行剧集数默认 1，范围 1–5，写入该任务记录，
   暂停后续传沿用；运行中调高可立即多开几集，调低时已开始的集继续下完。同一视频内多集并行时，索引写入串行。
   超出同时任务上限的任务按加入顺序排队，在下载面板、选集网格和下载库显示「排队中」，不显示进度条；排队任务保持 `running` 并标记 `queued`，
   交接期间 Android 后台保活不中断。任务完成或最终失败后释放名额。「补充更新并合并」在下载和随后的合并期间占用同一名额；
   单独的合并任务直接执行，不占名额。调高上限立即启动排队任务；调低时已开始的任务继续完成。
   排队任务可在「下载任务」栏移除；删除该视频的下载也会取消排队。入队时记下当前视频源，
   执行时作为 `download_episodes` 的 `sourceId` 传入。排队状态只在内存中，退出应用后任务恢复为已暂停。

## 失败行为

- ffmpeg 缺失时下载与合并命令报错，面板显示缺失提示。
- 加密流缺少解密计划、解密失败或解密后结构上仍含 CENC 样本入口时，该集先自动重试；
  重试耗尽后下载/合并才失败，提示无法解密下载的视频，不把密文文件交给系统播放器。
  进行中的下载任务在自动重试期间保持运行，不要求用户点「继续下载」。
- 合并时若各集流参数不一致且统一封装失败，整次合并失败，不留下半成品索引。
- iOS 因系统沙箱不能执行捆绑 ffmpeg CLI，下载与合并不可用；此为已核实的系统限制。
- 合并任一集未下载或已合并时整体失败，不产生新文件。
- 带清理意图的合并传 `verify`，先写临时文件并核对成片时长与各输入总时长；concat 中途读不到后续输入时
  ffmpeg 仍可能返回成功，时长明显偏短则判为失败，保留旧成片和单集。`download_clean_merged` 删除前再次确认
  成片是完整明文 MP4，单集齐全时同样核对时长；待删单集仍带 CENC 时拒绝清理。个别文件删除失败时保留其索引并报错。
- 补充更新读取剧集失败或列表为空时提示错误，不提示「暂无新剧集」；依赖原成片的任务在成片丢失后失败，不生成只含新集的文件。
- 补充合并要求最新合并文件仍存在；文件已删除时改为普通合并，不按缺失成片去 concat。
- 合并目录不是绝对路径或不可写时拒绝保存，已保存目录在合并时再次探测，失败则不写新文件。
- 切换合并目录时迁移已有成片失败，则回滚已移动文件，不改 `merge.json`。
- Android 未授予存储权限时不能切换到主存储目录，界面提示先授权。
- Android 点「定位合并文件」不得调用桌面 `reveal_item_in_dir`；打开失败提示无法打开合并文件。
- 索引或任务文件读取失败视为未知，下载库显示错误，不显示「暂无下载」，也不改写成空库。
- 覆盖安装不得删除应用数据目录中的下载文件；完整单集即使尚未写入索引，打开下载库时也要补回。
- 下载库覆盖页保持挂载时，新下载完成后必须重新读取列表，不能继续显示打开时的旧结果。
- 「我的」页贴顶「下载库」入口保留状态栏安全区，左右留白跟随页面 `--ios-page-inset`，宽屏与标题、列表对齐。
- 离开剧集后，进行中的下载任务仍出现在下载库；点任务可回到该视频继续观看。
- 关闭选集面板再打开后，该视频进行中或已暂停的下载进度仍显示在选集面板；点进度回到下载面板。
- Android 下载进行中切到其他应用时，任务继续，不得因进程休眠或 WebView 暂停而报视频源脚本超时。
- iOS 与 HarmonyOS 切到其他应用后系统会挂起进程，进行中的下载会中断，任务保留为已暂停，可手动继续。
- 退出应用后，未完成任务仍出现在下载库，除非用户点「移除」；重开后不自动开始，须手动继续。
- 同时下载上限保存失败时保留原值并提示。排队期间切换视频源后，该任务轮到执行时失败并释放名额，不从新源下载。
- 本地点播只打开下载索引登记的文件；索引没有对应单集或成片时 `/seg` 返回未找到，不把本地路径暴露给前端。
- 本地点播不得把整份本地 MP4 读进内存；超长或开放 Range 只返回当前 2 MiB 窗口。
- 断点续传失败时该集重新下载；已写入索引且结构上已是明文的完整单集不重下。
- 限流或会话冲突失败时保留该集半成品，任务保持下载中并显示等待原因，不把等待显示成失败。
- Cloudflare 挑战 `403` 按站点验证或普通下载失败处理，不显示成限流等待，也不因此降低主机并发。

## 验证命令

```sh
cargo check --manifest-path src-tauri/Cargo.toml --lib
pnpm build
pnpm check:i18n
pnpm check:i18n-packs
node scripts/fetch-ffmpeg.mjs
```

`pnpm build`、`pnpm check:i18n`、`pnpm check:i18n-packs` 与实测下载/合并属手动验证；常驻回归待核实。
