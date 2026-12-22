# VERA Studio —— 架构概览

**一句话：** 用户用自然语言描述一个应用；云端模型负责给出计划和程序文本，手机负责编译、校验、执行，并以原生 ArkUI 渲染。生成出来的程序运行在一个封闭的虚拟机里——它只能产出数据，不能直接触达平台。

这是面向快速理解的高层版本。包含代码与行号引用的完整分析见
[`architecture-analysis.md`](architecture-analysis.md)（[HTML](architecture-analysis.html)）和
[`architecture-analysis.zh-CN.md`](architecture-analysis.zh-CN.md)（[HTML](architecture-analysis.zh-CN.html)）。

---

## 设计不变量

| 不变量 | 为什么重要 |
|---|---|
| **组件目录是单一事实来源** | 编译器接受的签名、提示词中的组件说明、渲染器认识的节点类型，都由同一张表生成，三者不会在无人察觉的情况下彼此漂移。 |
| **生成结果在设备上校验** | 编译、类型检查、冒烟测试和修复都在本地完成，云端只提供文本。任何生成的程序都必须先通过检查，才会呈现给用户。 |
| **虚拟机是封闭的** | VM 不持有 ArkUI 对象、socket、计时器或时钟。它只返回数据，所有原生对象和系统调用都由宿主掌握。生成出错时，最多得到错误界面，或让程序陷入 trap（陷阱），不会演变成任意系统调用。 |
| **ArkUI 保持原生** | 屏幕上的每个元素都是真正的 ArkUI 组件。整个系统只有一个渲染器，作为生成程序与系统之间的桥梁。 |

---

## 1. 系统一览

![图 1 —— 系统地图：云端模型提供计划/源码文本；宿主应用负责路由、编译、运行封闭的 VM 并渲染；渲染器是通往 ArkUI 的唯一桥梁](figures/1-system-map.svg)

*图 1 —— 各部分运行在哪里。云端只写文本（计划和/或程序源码）；手机负责组装提示词、编译结果、运行 VM、渲染数据树并保存状态。平台访问通过排队的 effect（平台调用请求）离开宿主，结果以普通 handler dispatch 的形式返回。*

整个系统可以清楚地分为三层：

* **云端** —— 一个 OpenAI 兼容的聊天模型，负责编写*需求计划*、section 内容或完整程序。它不具备任何代码执行权限。
* **宿主应用** —— HarmonyOS ArkTS 应用，负责生成路由、编译器、VM、渲染器、项目存储、Chat、Widget 与平台集成。
* **平台边界** —— intent 分发、精选 SDK 适配器与 Calendar Kit。只有宿主会跨越这道边界，而且只能通过组件目录中登记的目标。

---

## 2. 语言与 UI 模型

VERA-L 刻意保持小巧：可 JSON 序列化的状态类（`@jsonable`）、`init()`、纯函数 `view(state)`，以及形如 `(state, value) -> state` 的 handler（事件处理函数）。状态不可变，`view` 在每次变化后重新求值。除 `std/ui` 外，语言还提供 `std/time`、`std/math`、`std/strings`，面向平台的 `std/sdk`，以及用于绘图与 3D 的 `std/gfx` 和 `std/scene`。

`std/ui` 由组件目录生成：目前有 **65 个组件**、**60 个 style set（样式集）**、**16 个图标**和 **6 个主题预设**。组件从基础原语（`Column`、`Text`、`Button`）一直覆盖到整屏组合（`Hero`、`Section`、`TileGrid`、`ProgressRing`、`Surface`、`World`）。语言刻意不提供数字格式化和字符串转整数，因此专门设计了带类型的数字组件。

![图 2 —— 一行目录同时供编译器签名、提示词段落和渲染器分支使用；渲染器在挂载时检查清单](figures/2-catalogue.svg)

*图 2 —— 目录三角。一行目录会变成三样东西：编译器接受的签名、供模型阅读的段落、渲染器绘制的分支。启动时会比对渲染器的节点类型清单与组件目录，因此新增组件不会悄无声息地画成一片空白。*

---

## 3. 从源码到执行

编译器是一条标准流水线，并且完全运行在手机上：**词法/语法分析 → 语义分析 → 字节码编译 → VBC2 JSON**。语义分析会在程序运行前检查类型、组件目录签名、handler 角色和 `sdk.call` 目标。诊断是结构化数据，在修复程序时会回传给模型。

VM 是一个精简的栈式虚拟机，共有 31 个操作码。它执行函数、闭包和状态更新，带有步数预算，并用错误码报告运行期 trap。由于 VM 不持有任何系统句柄，同一份字节码既能在应用里运行，也能在冒烟测试运行器和宿主检查中运行。

![图 3 —— 编译器流水线：源码 → 语法分析 → 语义分析 → 字节码编译 → VBC2 → VM；诊断驱动重试循环](figures/3-compiler.svg)

*图 3 —— 编译与检查都留在设备上。模型的回复不会被直接信任：只有通过语义分析才会变成字节码，并且在正式交付之前还要先做冒烟测试。*

---

## 4. 一个需求如何变成程序

三种生成模式共用同一条设备端流水线：**云端** OpenAI 兼容端点、**本地** llama.cpp 模型，以及返回源码与字节码的**服务端（server）**。关键配置（服务商、模型、密钥、服务端地址、Jev proxy）都在运行时提供并保存在设备上，从不编译进应用。

请求由**路由（route）**处理：

1. **Surface 路由** —— 看起来像游戏、玩具或绘画的请求会先被分类，可能变成一个完整的 `ui.Surface` 程序（编写、编译、交互试跑（play）、修复）。
2. **Agent 路由** —— 模型编写一份*需求计划*；手机向用户提出必须由人回答的问题，选择现成的部件（parts）或目录区块（sections），填充 section 内容，补写剩余的空位（holes），最后组装程序。简单界面可能完全不需要模型手写程序。
3. **整屏空位（whole-screen hole）** —— 前两条路都构建不出来时，把整个计划当作一个 section 写出。
4. **未构建（not built）** —— 否则给出明确结果和原因。

所有产出的程序最终都汇入同一道关口：**编译 → 冒烟测试（surface 程序还要做交互试跑）→ 有限次重试修复 → 交付并保存**。精修遵循同样的思路：结构化编辑复用已保存的组合记录，不需要模型；surface 编辑、widget 写入和通用模型精修则各有自己的定向循环与检查。

![图 4 —— 生成路径：组合优先、surface 与整屏；最终都汇聚到设备端编译、冒烟/交互试跑检查、修复与交付](figures/4-generation.svg)

*图 4 —— 三种得到程序的方式，共用同一道验证关口。诊断和试跑失败会被回传——以编辑形式或重新尝试——但轮数是有限的。*

---

## 5. 设备端执行与渲染

程序运行时，VM 的 `view(state)` 返回一棵全新的数据值树。解码器把它转换成带类型的 UI 节点，渲染器再把这些节点 **reconcile**（协调）到一棵持久的、带 `@Trace` 的观察树上。ArkUI 订阅这棵树，只重绘发生变化的部分。这也是 VERA 使用**三棵树**的原因：

1. VM 的视图树——每帧重建，随后丢弃；
2. 解码后的普通树——每帧重建，随后丢弃；
3. 被观察的 live tree（实时树）——跨帧存活，被逐字段写入。

三棵树是渲染器自己的数据结构；ArkUI 只提供 `@ObservedV2`/`@Trace` 的观察机制和组件/布局/绘制流水线，`reconcile` 是 VERA 的代码。

一次点击变成 VM 中的一次 handler 调用；新状态会被渲染并持久化。平台调用不会在 handler 内部直接执行：它们被排入 effect 队列，由宿主在 handler 返回后执行，结果仍通过与点击相同的 dispatcher（分发器）回到程序。

![图 5 —— 每帧的三棵树：VM 树与解码树重建后丢弃；@Trace 的 LiveNode 树跨帧存活，并被逐字段写入](figures/5-three-trees.svg)

*图 5 —— 渲染器为什么需要自己的一棵树：ArkUI 在观察对象被写入时重绘，而不是在接受替换时重绘。若替换节点而不是写入字段，VM 仍然正确，但屏幕会停留在旧帧。*

![图 6 —— 运行循环：view → decode → reconcile → ArkUI；点击执行 handler，effect 入队，结果以 dispatch 返回](figures/6-runtime-loop.svg)

*图 6 —— 一个循环，一条分支。循环是“状态 → 屏幕 → 点击 → 状态”；分支是 handler 内排队的平台调用，在 handler 返回后执行，并通过 dispatcher 把结果送回来。*

渲染器还负责计时器、旋转与 motion 动画、3D 帧循环；`ui.Surface` 通过共享的绘制器（painter）绘制矢量图形，`ui.World` 在独立线程上运行 Jolt 物理。Widget 复用同一套模型，但在卡片尺寸下仍施加严格预算，并由 form 扩展显示在桌面上。

**与 ArkUI 的映射。** 每种 VERA 节点都直接映射成真实的 ArkUI 组件：容器变成 `Column`/`Row`/可换行的 `Flex`/`Stack`/`Scroll`，控件变成 `Button`/`TextInput`/`Toggle`/`Slider`/`Select`/`Tabs`/`Progress`，矢量图形变成 `Path` 和 `Canvas`，3D world 使用 ArkUI 的 `Component3D`。布局完全交给 ArkUI 的布局引擎；主题提供颜色、字体、间距、圆角和控件高度，只有少量“适配手机”的常量（滚动高度上限、画布带高度、图片框高度）留在渲染器里。普通行会换行，控件不会被裁掉；包含 cell/card 的行按权重分配宽度；`ForEach` 的 key 同时包含位置和节点类型，节点类型变化时保留的组件会重建分支。普通内容由 ArkUI 自己绘制；`ui.Surface` 是真正的 `Canvas`，由 `paintGfx` 按程序返回的 shape 绘制；`canvas` 节点是缩放到 100×100 坐标系的子节点；`ui.World` 使用 `Component3D`。帧处理函数按显示刷新率运行（`displaySync`，回退为 16 ms 定时器）；计时器、`TextTimer`、`LoadingProgress`、motion 和 spin 通过宿主维护的 `@Trace` 字段推进。

---

## 6. 宿主应用

整个应用是一个 ArkTS/ArkUI 应用，包含一个 UIAbility、一个 form 扩展和一个 VPN 扩展。

* **导航** —— `AppShell` 承载项目库、项目页、Generate 界面、已保存程序的 Runner、Chat、Apps、Settings 和 widget 绑定。
* **Generate** —— 负责路由、提示词组装、重试循环、指标与 run log（运行日志）。
* **Runner** —— 为已保存版本承载 `VeraPreview`，并负责状态恢复。
* **Chat** —— 第二个生成入口；助手回复可以请求生成一个 widget，由同一条路由构建并就地渲染。
* **Widget** —— 两种桌面卡片（项目启动器与项目实时视图），由 form 扩展刷新。
* **存储** —— 项目、版本、保存的程序状态和设置都位于应用沙箱；run log 为每次完成的运行追加一条 JSON 记录。
* **Effect** —— intent、精选 SDK 适配器与 Calendar Kit 都只能通过宿主访问，并配有确认弹窗和明确的应答契约。相机有两条路径：`CameraKit.PhotoOutput.capture` 打开系统相机选择器，把照片复制进应用沙箱，再返回一个 `file://` URI 供 `ui.Image` 显示；`ui.Camera` 则是应用内真正的 `XComponent`，背后是 CameraKit 预览会话，自带快门，返回同样落在沙箱里的照片 URI。应用声明 `ohos.permission.CAMERA`，并在首次使用时请求。
* **USB 网络** —— 可选的 VPN 扩展允许手机在 Wi-Fi 较差时借用电脑的网络。

---

## 7. 设备验证结果

这套架构已在真实 HarmonyOS 设备（`SGT-AL10`，OpenHarmony 7.0，API 26）上完成端到端验证；云端端点使用 DashScope，并开启 Jev proxy：

| 运行 | 请求 | 路径 | 结果 |
|---|---|---|---|
| 1 | “a packing checklist for a weekend trip” | 组合优先 | **6.6 秒**就绪；5 次模型请求；3,542 输入 / 292 输出 token |
| 2 | “change the title to Weekend Packing List” | 模型编写程序（精修） | **第 1 次尝试**编译通过，用时 **7.3 秒**；2 次模型请求 |
| 3 | “a shopping checklist”（上游合并后） | 组合优先 | **4.9 秒**就绪；5 次模型请求 |
| 4 | “a button that takes a photo with the camera and shows the photo” | 组合优先 + 相机 SDK 适配器 | **11.1 秒**就绪；系统选择器返回 **7,471,379 字节**的 JPEG；照片在生成界面的 `ui.Image` 中显示 |
| 5 | Exam Prep 启动需求 | 组合优先 + 固定 `ui.Camera` section | 应用内 **1440×1080** 实时预览；点击 **Capture page** 保存 **1,696,832 字节**的 JPEG，并显示在预览下方 |

生成的界面以原生 ArkUI 渲染——先是一份可用的 checklist，随后是修改后的标题与进度卡片。设备端 run log 记录了每次运行自身的指标和最终判定（verdict），验证了单次运行指标、终态记录和模型调用计数都按设计工作。65 种节点类型的组件目录与渲染器不变量在整个过程中保持成立。运行 4 完整验证了相机适配器：生成的“Camera Snap”界面点击按钮后，`sdk.call` 打开带取景器的系统相机选择器，照片被复制到 `{filesDir}/vera/photos/`（7.47 MB），渲染器再把它当作普通 `ui.Image` 显示；首次使用相机时还弹出了带声明理由的 CAMERA 权限弹窗；之后的拍摄复用这次授权。运行 5 验证的是应用内预览路径：Exam Prep 界面现在包含 **Photograph** section，相机在应用内部运行；快门通过 `photoAssetAvailable` 返回 1,696,832 字节的 JPEG，渲染器把它显示在仍然运行的预览下方。

**本次运行未覆盖：** 服务端模式、本地生成（缺少 llama.cpp 支持）、embedding 检索（embedding 模型不可用，退回关键词检索）、intent/Calendar effect、3D 物理（缺少 Jolt 支持）。桌面卡片已在修复 `ets/widgets.abc` 打包问题后单独验证。这些都是已记录的边界，不是被测路径的失败。

---

## 8. 模型编写代码的质量与性能保障

系统不保证生成的程序一定正确；它保证的是：未经验证的程序不会交给用户。对模型手写的代码——surface 程序、写出的 section、整屏兜底——有五道防线：

* **约束输入。** 语言很小，UI 词汇也是封闭的；surface/3D 编写器会拿到专用指南，内含逐字保留的完整示例，组件目录也会先裁剪到它被允许使用的范围。surface 指南明确列出了试跑时必须满足的限制：约 200 个运动物体、每帧约 1,500 个 shape、360×640、控件在拇指够得到的位置、不做逐像素计算。
* **编译与检查。** 每条模型回复都会先解析，再按组件目录和 SDK 索引做类型检查；handler 角色、widget 契约和平台目标都会被拦在执行之前。
* **交付前先运行。** 冒烟测试会启动、绘制或构建程序，把每个 handler 调用两次，拒绝空白界面，捕获 trap；surface 随后按脚本点按、拖动，做 240 帧交互试跑，3D world 在物理模拟下试跑 600 帧。写出的 section 还要由 Jev 逐项对照 need，判断是否完成。
* **修复有次数上限。** surface/3D 最多写两次（第二次开启 thinking），每次最多两轮编辑修复；section 最多询问 7 次、编辑 3 轮，并检测截断和重复回复，最后开启 thinking 再试一次，token 预算最多放宽到 3 倍；整程序最多尝试 3 次。
* **限制成本。** 输出预算从编辑的 2,000 token 到整程序的 32,768 token；工具调用轮次和尝试次数都有上限。手机上每帧耗时按 3.6 ms + 0.31 µs × VM 步数 + 4 µs × shape 数预测；surface 每帧必须低于 12 ms，world 的事件处理与重建必须低于 8 ms，超出预算的程序会被退回修复。

这并不保证语义正确：Jev 读的是代码而不是实际行为，游戏规则仍可能出错，而所有检查都通过（已记录一个轮盘赌赔付的 bug）。整屏兜底是验证证据最少的路径——121 条基准提示词中没有一条由整屏交付——所以它有同样的检查，但实测证据少于 surface 路由。

---

## 9. 设计取舍

* **安全性来自构造方式。** 生成的程序可能写错，但无法发起任意系统调用；平台访问必须经过目录条目和宿主侧的确认/应答路径。
* **设备上的快速迭代。** 编译、诊断与修复循环都在本地完成，模型输出无需往返即可检查。
* **同一套词汇，三方共用。** 组件目录的修改会同时传播到编译器、提示词和渲染器。
* **生成过程有上限。** 重试次数、修复轮数、工具调用轮数和输出长度都有上限，因此成本与延迟可预期。
* **显式降级。** 缺少可选的原生能力时，embedding 检索、本地生成或 3D 物理会关闭，并明确告知用户，而不是静默失败。
* **有意识的取舍。** `std/sdk.call` 用更弱的 intent 值编译期检查换取更广的平台覆盖；Jev proxy 让所有选择都走同一个云端模型，配置更统一，但代价是失去 Jev 原生的校准置信度。

---

## 10. 延伸阅读

* **完整分析（英文）：** [`architecture-analysis.md`](architecture-analysis.md) · [HTML](architecture-analysis.html)
* **完整分析（中文）：** [`architecture-analysis.zh-CN.md`](architecture-analysis.zh-CN.md) · [HTML](architecture-analysis.zh-CN.html)
* **Agent 与组合：** [`agent.md`](agent.md)
* **`std/ui` 参考：** [`std-ui.md`](std-ui.md)
* **Intent 应答契约：** [`intent-call-contract.md`](intent-call-contract.md)
* **实时数据与 widget：** [`live-sources.md`](live-sources.md)、[`live-widget-proof.md`](live-widget-proof.md)
* **图表：** [`figures/`](figures/)