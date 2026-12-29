# FlovaKoda 宣传视频制作单（PortLoop v0.1）

- 工具：FlovaKoda（Flova AI 视频 Agent 工作台，https://flova.tv / https://flova.ai）——对话式生成/剪辑，支持参考片风格、自动剪辑、配乐、字幕、多机位。
- 产出：① 16:9 主片 60-90s（B站/YouTube/X/HN 首屏）② 9:16 竖屏切片 30s（抖音/小红书/Shorts）③ 15s 纯字幕卡点版（X/GIF 备用）
- 原则：先录真实素材再进 FlovaKoda 剪；所有数字必须是真实跑出来的（当前：迁移规则覆盖 279 条官方 Fabric API 26.1 重命名（140 类 + 139 成员）、22 条检测规则（PL001–PL022）、0 依赖）。

---

## 一、先录这 6 段素材（屏幕录制，1920x1080，60fps，终端字号 ≥16，深色主题）

| # | 文件名 | 录制内容（命令/操作） | 时长 | 用途 |
|---|---|---|---|---|
| 1 | `01-before.mp4` | `node bin/portloop.js scan fixtures/legacy-1.21-mod`，红色 error 列表滚动 | 8-10s | 开场「痛点」 |
| 2 | `02-migrate.mp4` | 复制夹具到临时目录后 `node bin/portloop.js migrate <tmp> `，绿色 changes 逐条出现、`manual` 清单 | 10-12s | 核心演示 |
| 3 | `03-report.mp4` | `node bin/portloop.js report <tmp> --out report.md`，打开渲染后的 `report.md`（VS Code Markdown 预览上下滚） | 8s | 证明有交付物 |
| 4 | `04-verify.mp4` | `node bin/portloop.js verify <tmp> --skip-build`（快速，展示 detect+跳过说明）或真实 `verify` 跑 `build`（如有网/依赖缓存，录成功或失败归因界面） | 8-12s | 「证明它真能跑 / 失败会归因」 |
| 5 | `05-mcp.mp4` | `node bin/portloop.js mcp`，在任意 MCP 客户端里出现 4 个工具 `portloop_scan/migrate/verify/report` 并调用一次 `portloop_scan` | 8-10s | 差异化亮点（Agent 可调用） |
| 6 | `06-after.mp4` | `node bin/portloop.js scan fixtures/modern-26.4-mod` 绿色 `ok: true`，或迁移后临时目录再 scan 显示 error 大减 | 6-8s | 结尾对比 |

> 录制命令（Git Bash）：
> ```bash
> cd portloop
> TMP=$(mktemp -d) && cp -r fixtures/legacy-1.21-mod/* "$TMP"/
> node bin/portloop.js scan fixtures/legacy-1.21-mod
> node bin/portloop.js migrate "$TMP"
> node bin/portloop.js report "$TMP" --out "$TMP/report.md"
> node bin/portloop.js verify "$TMP" --skip-build
> node bin/portloop.js mcp
> ```
> 录屏时终端窗口铺满，清屏先 `clear`；每条命令敲半截再回车（真实手感）。

---

## 二、FlovaKoda 主提示词（中文，直接粘贴到对话）

```
你是我的视频剪辑 Agent。用我上传的 6 段屏幕录制素材，做一条 75 秒的开发者工具宣传片（16:9，1920x1080，30fps）。

主题：PortLoop —— 一条命令把 Fabric 模组迁移到 Minecraft 26.x，并证明它真能跑。
风格：极客 / 终端美学 / 快节奏科技评测（参考 MKBHD 的节奏 + Fireship 的字幕卡点）。深色背景，青绿色强调色（#3DDC97），无真人出镜。
语气：冷静、自信、不浮夸，用事实和数字说话；不要「颠覆」「最强」这类词。

素材使用：
- 01-before.mp4 放 0-8s：全屏 + 局部放大红色 error 区，叠字「26.1 去混淆之后，你的模组还能编译吗？」
- 02-migrate.mp4 放 8-24s：命令 `portloop migrate ./mod`，changes 逐条高亮；字幕「一条命令：改构建脚本、换映射、修 Fabric API 重命名」；关键数字角标「140 类 + 139 成员官方重命名规则」
- 03-report.mp4 放 24-36s：`report.md` 滚动，字卡「迁移报告：改了什么 / 还剩什么要人工」；配一句「mixin 多的部分不糊弄，列成 manual 清单」
- 04-verify.mp4 放 36-52s：verify 输出，字幕「编译 → 无头启动 → GameTest → 失败归因」；若为失败画面，用红色标签「失败也能定位到文件:行」
- 05-mcp.mp4 放 52-62s：MCP 工具列表，字幕「还能作为 MCP server 给编码 Agent 调用」
- 06-after.mp4 放 62-70s：绿色 ok，字幕「迁移完，再扫一遍：干净」
- 最后 70-75s：纯字卡 + 命令示例：`portloop scan .` → `portloop migrate .` → `portloop verify .`；角标「开源 · MIT · Node 零依赖」；结尾打字机出现 GitHub 地址占位「github.com/Alickra/portloop」

字幕：中文字幕烧录在底部居中（字号大、白色、深色描边），关键词用青绿色高亮；每屏不超过 14 字，按节拍切换。命令片段用等宽字体居中卡片。
转场：硬切 + 终端光标闪烁；不要花哨 3D 转场。
配乐：低调的合成器电子/lo-fi 科技感，鼓点跟随字幕卡点，音量 -16 LUFS，旁白出现时压低到 -22dB。
旁白（中文女声或中性声，语速偏快 1.1x）：
0-8s：「Minecraft 26.1 去混淆，Fabric 停用 Yarn。所有模组，都得迁移。」
8-24s：「PortLoop，一条命令：改构建脚本、换 Mojang 映射、修 Fabric API 重命名。」
24-36s：「它会生成迁移报告——改了什么，还剩什么必须人工处理。」
36-52s：「然后编译、无头启动、跑 GameTest。跑不起来？失败归因直接指到文件和行号。」
52-62s：「它还是一个 MCP server，编码 Agent 可以直接调用。」
62-75s：「迁移、验证、开源。PortLoop，链接在简介。」

输出：一条 16:9 成片 + 自动切一条 9:16 竖屏版（只保留 0-8 / 8-24 / 36-52 / 70-75 四段，字幕放大居中）。
```

---

## 三、FlovaKoda 英文版提示词（YouTube / X / HN 用）

```
Edit a 75-second developer tool launch video (16:9, 1920x1080, 30fps) from my 6 screen recordings.

Subject: PortLoop — one CLI that migrates a Fabric mod to Minecraft 26.x and proves it still runs.
Style: terminal aesthetic, fast-paced tech review (MKBHD pacing + Fireship caption cuts), dark background, mint accent (#3DDC97), no people.
Tone: calm, factual, no hype words.

Shot plan:
- 01-before.mp4, 0-8s: full screen, punch-in on red errors. Caption: "Minecraft 26.1 is unobfuscated. Fabric retired Yarn. Every mod has to be ported."
- 02-migrate.mp4, 8-24s: `portloop migrate ./mod`, highlight each change. Caption: "One command: build script, Mojang mappings, Fabric API renames." Badge: "140 class + 139 member official rename rules".
- 03-report.mp4, 24-36s: scroll migration-report.md. Caption: "A migration report: what changed, and what still needs a human."
- 04-verify.mp4, 36-52s: verify output. Caption: "Compile, headless launch, GameTest, failure triage." If it fails: red tag "triage points to file:line".
- 05-mcp.mp4, 52-62s: MCP tool list. Caption: "Also an MCP server — coding agents can drive the loop."
- 06-after.mp4, 62-70s: green ok. Caption: "Scan again after migrating: clean."
- 70-75s: text card with the 3 commands and "Open source · MIT · zero dependencies"; typewriter GitHub URL placeholder.

Captions: burned in, bottom center, large white with dark stroke, mint keywords, max 8 words per screen, cut on beat. Commands in centered monospace cards.
Transitions: hard cuts, blinking cursor only.
Music: minimal synth / lo-fi tech, beat-locked cuts, -16 LUFS, duck to -22dB under voice.
Voiceover (confident neutral voice, 1.1x):
0-8: "Minecraft 26.1 is unobfuscated, and Fabric retired Yarn. Every mod has to be ported."
8-24: "PortLoop does it in one command: build script, Mojang mappings, Fabric API renames."
24-36: "You get a migration report: what changed, and what still needs a human."
36-52: "Then it compiles, launches headless, runs GameTest — and triages failures to file and line."
52-62: "It's also an MCP server, so coding agents can drive the loop."
62-75: "Migrate. Verify. Open source. PortLoop — link in the description."

Deliver: 16:9 master + 9:16 vertical cut (keep 0-8, 8-24, 36-52, 70-75; bigger centered captions).
```

---

## 四、9:16 竖屏切片提示词（30s）

```
从 16:9 成片剪一条 30 秒竖屏（1080x1920）：
0-6s 用 01-before（错误放大 + 大字「26.x 迁移，救命」）
6-16s 用 02-migrate（命令 + 「一条命令」大字）
16-24s 用 04-verify（「编译→无头→GameTest」流程字卡）
24-30s 用 06-after + 结尾字卡 + GitHub 地址
字幕每屏 ≤ 7 字，居中偏上，青绿色高亮关键词；保留旁白，BGM 同主片。
```

---

## 五、发布文案与素材的对接（替换占位符）

- 标题（B站）：`一条命令把 Fabric 模组迁移到 26.x，还证明它真能跑｜PortLoop 开源`
- 标题（YouTube）：`PortLoop — Migrate a Fabric mod to 26.x and prove it runs`
- 封面字（16:9 与 9:16 各一版）：`26.x 模组迁移` / `一条命令 · 迁移完还能跑`
- 简介里的 GitHub 链接、安装命令在成片后统一替换。
- 所有数字（规则数、检测数、迁移前后 error 数）以真实输出为准；若改动代码后数字变了，先改提示词角标再导出。


---

## 六、已生成的现成素材（2026-12-29，可直接上传 FlovaKoda）

上级工作区 `video-assets/` 下已有真实 CLI 输出驱动的素材，可跳过录屏直接进 FlovaKoda：

| 路径 | 内容 | 用途 |
|---|---|---|
| `video-assets/out/portloop-promo-16x9.mp4` | 59s 成片（1920x1080，H.264+AAC，中文 TTS 旁白+合成铺底） | 直接上传给 FlovaKoda 重剪/换风格，或直接发布 |
| `video-assets/out/portloop-promo-9x16.mp4` | 48s 竖屏版（1080x1920） | 抖音/小红书/Shorts |
| `video-assets/frames/*.png` | 10 张 16:9 帧（01-before / 02-migrate / 02b-manual / 03-report / 04-verify / 04b-verify-fail / 05-mcp / 06-after / 07-pain / 08-end） | 上传给 FlovaKoda 作为画面素材 |
| `video-assets/frames-vertical/*.png` | 6 张 9:16 帧 | 竖屏重剪素材 |
| `video-assets/audio/seg01..seg10.wav` | 10 段中文旁白 | 旁白音轨 |
| `video-assets/raw/*.txt` | 真实 CLI 输出文本 | 想重做帧时的原始数据 |

### FlovaKoda 界面填写步骤（新对话页）

1. 点 **「先导入素材」** → 选择 `video-assets/frames` 整个文件夹（或直接选 `video-assets/out/portloop-promo-16x9.mp4` 让 Agent 重剪）。
2. 输入框粘贴下面的提示词（用现成素材的版本）。
3. 左下角「放到」保持 **新项目**（会自动建项目，可改名 `PortLoop 宣传片`）。
4. 点发送，等 Agent 出初版；不满意就在对话里说「镜头 2 换更快的节奏 / 字幕放大 / 配乐换合成器」迭代。

### 现成素材版提示词（中文，直接粘贴）

```
用我上传的素材（10 张 PortLoop 终端风格画面帧 + 18 段中文旁白音频），剪一条 60 秒开发者工具宣传片，16:9，1920x1080，30fps。
风格：终端美学 / 极客 / 快节奏科技评测（MKBHD 节奏 + Fireship 字幕卡点），深色背景，青绿色强调色 #3DDC97，无真人出镜，冷静不浮夸。

镜头顺序与时长按旁白对齐：
1. 07-pain  + seg01（6.8s）「26.1 去混淆 · Yarn 退役」——开场痛点
2. 01-before + seg02（5.0s）scan 32 个 error
3. 02-migrate + seg03（10.4s）migrate 29 处变更
4. 02b-manual + seg04（3.9s）manual 清单
5. 03-report + seg05（5.1s）迁移报告
6. 04-verify + seg06（4.5s）verify PASS
7. 04b-verify-fail + seg07（5.7s）verify FAIL → triage 到坐标
8. 05-mcp + seg08（4.6s）MCP server
9. 06-after + seg09（4.1s）0 errors
10. 08-end + seg10（5.2s）口号 + GitHub 地址

字幕：烧录在底部，白字深描边，关键词青绿高亮，每屏 ≤14 字；命令片段用等宽卡片。
转场：硬切 + 光标闪烁，不要花哨 3D 转场。
配乐：低调合成器，音量 -16 LUFS，旁白时压低到 -22dB；旁白用我上传的音频。
输出：16:9 成片 + 自动切一条 9:16 竖屏（只留 1 / 3 / 7 / 9 / 10 五段，字幕放大居中）。
```
