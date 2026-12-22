# VERA Studio 的 HarmonyOS 架构分析

**分析范围。** 本文分析本仓库（`deal-studio-ohos`，应用包名 `com.vera.probe.dyn`）的实现与文档，并以一台已连接的真实 HarmonyOS 设备上的端到端运行结果作为验证。内容覆盖 VERA-L 语言、编译器、虚拟机、生成流水线、设备端执行与渲染、宿主应用结构、原生层，以及设备上的实测行为。

**分析对象。** 分支 `cortex/persisted-run-log`，提交 `d6d9797`（即 PR #55 分支合并上游 `main`（`6c70d37`）之后的状态）。

**证据标记。** `[C]` 表示结论已在代码中核对，并给出 `path:line`；`[D]` 表示已在仓库文档中核对；`[E]` 表示本次会话在设备上实际观察到的结果，并引用了相应命令输出或日志行。凡是文档与代码已经不一致的地方，本文会在相应位置说明（尤其是 `docs/vera-ui-architecture.md`——该文件本身也标注了这一点——以及 `docs/architecture.html` 中较旧的计数）。

---

## 0. 摘要

VERA Studio 是一个 HarmonyOS 应用：用户用自然语言描述需求，应用在设备上把它变成一个由原生 ArkUI 组件构成的可运行程序。生成出来的应用是一个 **VERA-L** 程序——一门刻意保持小巧的静态类型语言。程序主要由云端聊天模型编写，**在手机上编译**，由进程内的**虚拟机**执行，再由唯一的渲染器把 VM 输出的数据树映射成 ArkUI 界面。

整个设计里，生成程序从不直接触碰 ArkUI，也不直接调用平台能力：它只返回*数据*，所有原生对象和系统调用都由宿主掌握。

支撑这套架构的是三个关键决策：

1. **组件目录（catalogue）是单一事实来源。** `std/ui` 的每个组件都由同一张表描述；编译器所接受的签名、提示词中的组件说明、渲染器认识的节点类型，全部从这张表生成（[C] `entry/src/main/ets/vera/VeraUiCatalog.ets:167`、`VeraCompiler.ets:1231`、`VeraUiCatalog.ets:811` 的 `describeCatalogForPrompt`）。渲染器另外维护一份显式的节点类型清单，并在挂载时与组件目录比对，发现漂移就报错（[C] `components/VeraPreview.ets:607`、`:618-627`）。
2. **编译与检查都发生在设备上。** 模型的回复会先在本地解析、按目录和平台索引做类型检查、编译成 VBC2 字节码，再经过冒烟测试，确认可用之后才会被呈现（[C] `VeraCompiler.ets:3426`、`GeneratePage.ets:1579-1808`、`VeraSmoke.ets`）。编译器诊断最多回传给模型三次，用于修正。
3. **虚拟机是封闭的。** VM 依靠一张外部函数表执行字节码，自身不持有任何系统句柄。唯一向外的通道，是 handler 中排队的 *effect*：handler 返回之后，才由宿主执行（[C] `VeraInterpreter.ets:133`、`VeraUi.ets:440-470`、`VeraPreview.ets:2423`）。因此，一次生成出错最多产生错误界面，或让程序陷入 trap（陷阱），而不会演变成任意系统调用。

目前屏幕构建分为两条路径，由路由（route）选择：

* **组合优先（agent）路径** —— 模型用 JSON 写一份*需求计划*（plan of needs）；手机挑选现成的部件（parts）或目录区块（sections），让模型填充内容，然后在设备上组装并编译。简单的界面可能完全没有模型手写的程序。
* **模型编写程序路径** —— 模型直接写出完整的 VERA-L 程序（从零生成、作为 refinement，或作为游戏/surface/3D 程序），并根据编译诊断重试。

两条路径最终汇合到同一处：VBC2 → VM → 数据 UI 树 → ArkUI。程序状态按项目版本持久化，每次运行还可以向 run log（运行日志）追加一条记录。

**关键数字（均已在当前代码树中核对）：** `entry/src/main/ets` 下共 71,256 行 ArkTS；`std/ui` 目录有 65 个组件；60 个 style set；16 个图标；6 个主题预设；31 个 VM 操作码；主提示词 `vera-skill.txt` 共 317 行；3 种生成模式；程序可使用 7 个 `std` 模块。

![图 1 —— 各部分运行在哪里：云端模型提供计划/源码文本；宿主应用负责路由、编译、执行封闭的 VM 并渲染；渲染器是通往 ArkUI 的唯一桥梁](figures/1-system-map.svg)

*图 1 —— 系统地图。VM 不持有系统句柄：数据送给渲染器，点击以 handler dispatch 的形式返回，平台调用则通过排队的 effect（平台调用请求）离开。*

---

## 1. 仓库与宿主应用地图

| 组成 | 位置 | 作用 |
|---|---|---|
| 应用清单 | `AppScope/app.json5`、`entry/src/main/module.json5` | Bundle `com.vera.probe.dyn`；包含 `EntryAbility`、`VeraFormAbility`（卡片）与 `UsbNetAbility`（VPN） |
| UI 页面 | `entry/src/main/ets/pages/` | `AppShell` 导航；`Index`（项目库）、`ProjectPage`、`GeneratePage`、`RunnerPage`、`ChatPage`/`ChatListPage`、`AppsPage`、`SettingsPage`、`WidgetBindPage` |
| 渲染器 | `entry/src/main/ets/components/VeraPreview.ets`（5,460 行） | 唯一负责绘制生成程序并分发输入的组件 |
| 语言 | `entry/src/main/ets/vera/VeraCompiler.ets`（3,435 行）、`VeraInterpreter.ets`（627 行） | 词法/语法分析、语义检查、字节码编译；虚拟机 |
| UI 模型 | `VeraUi.ets`（1,226 行）、`VeraUiCatalog.ets`（882 行）、`VeraTheme.ets`（632 行）、`VeraIcons.ets`（69 行）、`VeraGfx.ets`（439 行） | 视图树解码/校验、组件表、样式预设、图标、矢量绘图 |
| 组合 | `VeraCompose.ets`（4,866 行）、`VeraTemplates.ets`（4,485 行）、`VeraLayouts.ets`、`VeraHoles.ets`、`VeraComposition.ets` | parts、sections、layouts、holes，以及可组合记录 |
| Agent | `entry/src/main/ets/vera/agent/` | 路由（`VeraBuildRoute`）、需求计划（`NeedsPlan`）、选择（`NeedsChoose`）、对齐、填充、各 section 编写器、surface/3D/widget 编写器、surface 交互试跑 |
| 模型 | `DeepSeekEngine.ets`（1,341 行）、`LlamaEngine.ets`（206 行 + NAPI） | 云端 OpenAI 兼容聊天；设备端 llama.cpp |
| 发现 | `VeraIntentRegistry.ets`、`VeraIntentIndex.ets`、`VeraSdkIndex.ets`、`VeraUiIndex.ets`、`VeraEmbeddings.ets` | 对 intent、SDK 函数和 UI 组件做关键词与 embedding 检索 |
| 平台边界 | `VeraIntents.ets`、`VeraSdkBackend.ets`（5,430 行）、`VeraCalendarSdk.ets` | `insightIntentDriver` 分发、精选 SDK 适配器、Calendar Kit |
| 存储 | `ProjectStore.ets`（451 行）、`SettingsStore.ets`（404 行）、`VeraRunLog.ets` | 项目/版本/状态、设备设置、运行日志 |
| Widget | `VeraLiveWidget.ets`（1,106 行）、`LiveFormService.ets`、`FormBindings.ets`、`formability/VeraFormAbility.ets`、`widget/` | 桌面卡片与 form 扩展 |
| 原生 | `entry/src/main/cpp/`（2,507 行） | `libllama.so`（llama.cpp）、`libphys.so`（Jolt）、`libusbnet.so` |
| 宿主检查 | `tools/vera-harness/`（约 70 项检查） | 基于 Node 的 `.ets` 运行器、模拟模型（mock）、渲染验证图 |

模块声明了一个 UIAbility（`EntryAbility`）、一个 form 扩展（`VeraFormAbility`）和一个 VPN 扩展（`UsbNetAbility`）（[C] `entry/src/main/module.json5`）；form 与 VPN 分别见 §6.7、§6.10。应用面向 OpenHarmony（`runtimeOS: "OpenHarmony"`）。

---

## 2. VERA-L 语言

### 2.1 表面语法

VERA-L 的语法被刻意压得很小。词法分析器的关键字集合是 `import as from class function async let if else while for of break continue return true false null try catch new`（[C] `VeraCompiler.ets:422-425`）。语法分析器接受：

* import（例如 `import * as ui from "std/ui"`）；
* 带类型字段的 `@jsonable` 类——该注解标出哪些状态类可以被宿主序列化；
* 函数，包括 `async` 函数和 lambda；
* `let`、赋值、`if`/`else`、`while`、`for (... of ...)`、`break`、`continue`、`return`、`try`/`catch` 以及表达式语句（[C] `VeraCompiler.ets:851-930`）；
* 表达式：数字、字符串、布尔、null、数组、对象字面量、字段访问、下标、调用、一元/二元运算、lambda、`await`，以及保证非空的 `!` 后缀（[C] `VeraCompiler.ets:178-291`）。

注释只有 `//` 一种；块注释无法解析（[D] `docs/examples/shanghai-layover.vera:13-14`；[C] `VeraCompiler.ets:468-480`）。字符串字面量支持 `\n`、`\t`、`\\`、`\"` 和 `\uXXXX` 转义（[C] `VeraCompiler.ets:505-537`）。不过，平台参数仍然以扁平的 name/value 数组传入，由宿主拼出 JSON 负载，这样程序本身不需要构造任何 JSON 文本（[D] `docs/intent-call-contract.md:10-25`）。

语言本身经历过演进：`docs/examples/shanghai-layover.vera` 和仓库里的 `vera-src/` 源码会 import `std/intent` 与 `std/calendar`，而当前编译器已不再注册这两个模块。现在注册的模块是 `std/ui`、`std/time`、`std/math`、`std/strings`、`std/sdk`、`std/gfx`、`std/scene`（[C] `VeraCompiler.ets:1602-1608`）。已保存的程序仍能运行，因为执行的是存档的 VBC2，而不是从源码重新编译；但那些旧*源码*只是历史产物。

### 2.2 类型

类型系统包含基础类型（`int`、`number`、`string`、`boolean`）、类类型（以 `std/gfx:Shape` 这样的 identity 字符串标识）、数组、可空类型、函数类型和命名空间类型（[C] `VeraCompiler.ets:293-355`）。语义分析器依据子类型规则判断可赋值性（`identical`、`subtypeOf`、`assignable`，`VeraCompiler.ets:355-390`），并强制检查所有外部函数的签名。

**状态类**是程序契约的一部分：`init()` 返回它，每个 handler（事件处理函数）接收并返回它，`view(state)` 读取它。跨版本携带状态时要做形状检查：VM 会暴露它构造过的每个类的 identity 与字段列表（`classShapes`，[C] `VeraInterpreter.ets:154-161`），宿主仅在 stamp 与形状都匹配时才恢复保存的状态（[C] `ProjectStore.ets:143-171`、`VeraStateCarry.ets`）。

### 2.3 程序契约

一个程序就是一组函数；VM 可以把其中任意一个当作入口调用（[C] `VeraCompiler.ets:2572-2575`）。宿主与各项检查依赖以下约定：

| 入口 | 签名 | 用途 |
|---|---|---|
| `init` | `() -> AppState` | 启动时得到初始状态（[C] `VeraPreview.ets:704`） |
| `view` | `(state) -> ui.View` | 每次渲染（[C] `VeraPreview.ets:1102`） |
| handlers | `(state, value: number\|string\|boolean) -> state`，或 `(state, pointer: gfx.Pointer)`，或 `(state, event: scene.Event)` | 点击、输入框、surface、3D 事件（[C] `VeraCompiler.ets:3094-3108`） |
| `widget` | `(state[, size]) -> ui.View`，同步 | 桌面卡片（[C] `VeraCompiler.ets:1567-1579`） |
| `widgetRefresh` | 同步更新卡片 | 卡片的周期性刷新（[C] `VeraCompiler.ets:1579-1585`） |

编译器会推导出 handler 映射（`CompileResult.handlers`），以便在程序正式交付之前，冒烟测试运行器能逐个调用所有 handler（[C] `VeraCompiler.ets:3043-3060`）。

### 2.4 `std/ui` —— UI 语言

`std/ui` 不是手写的：编译器看到的模块接口由目录生成（[C] `VeraCompiler.ets:1231-1259`）。组件目录目前包含 **65 个组件**（[C] `VeraUiCatalog.ets:167`；按条目计数），覆盖基础组件与组合组件，例如 `Column`、`Row`、`Card`、`Scroll`、`Text`、`Spacer`、`Image`、`Path`、`Button`、`Cell`、`TextField`、`Toggle`、`Checkbox`、`Slider`、`Canvas`、`Grid`、`Motion`、`Layers`、`Transform`、`Surface`、`World`、`ListItem`、`Ticker`、`Divider`、`BackHandler`、`Progress`、`ProgressRing`、`Select`、`Tabs`、`AppTheme`、`Hero`、`AdaptiveColumns`、`Header`、`Section`、`ListGroup`、`InsetBanner`、`EmptyState`、`Stat`、`MetricGroup`、`TileGrid`、`Tile`、`NumberText`、`ClockText`、`NumberStat`、`NumberField`、`TimeField`、`DateField`、`NumberListItem`、`ActionBar`，以及 timeline、table、sparkline 等组合组件。

目录中的每一行都带有语言名称、节点类型、带类型的属性、简介、可选的“何时使用”指导字符串，以及卡片渲染器是否支持它（[C] `VeraUiCatalog.ets:42-82`）。样式是封闭集合：共定义了 **60 个 style set（样式集）**（[C] `VeraUiCatalog.ets:84`），`resolveStyle` 把样式名映射成具体的样式词汇（[C] `VeraUiCatalog.ets:682`）。

![图 2 —— 一行目录同时供三方使用：编译器签名、提示词段落和渲染器分支；渲染器在挂载时检查清单](figures/2-catalogue.svg)

*图 2 —— 组件目录三角。组件目录与渲染器一旦发生漂移，启动时就会报告，而不是等用户在生成的应用里看到一块空白才发现。*

带类型的数字是专门为真实故障模式设计的一层：语言没有数字格式化，也没有从字符串转回整数的方法。`IntText`/`IntStat`/`IntListItem` 直接接收数字，`IntField`/`TimeField` 返回数字；解码器通过 `formatVeraNumber` 统一格式化（[C] `VeraUi.ets:89-160`，`VeraUi.ets:61-82` 中的 `VeraUiNode.numberValue/prefix/suffix/decimals`）。

组件目录还定义了 **34 个核心组件**：当目录被裁剪时，这些组件始终会描述给模型（[C] `VeraUiCatalog.ets:703-713`），其余组件则由 embedding 选择（`selectUiComponents`，[C] `VeraUiCatalog.ets:738`）。

### 2.5 其他 `std` 模块

| 模块 | 内容 | 出处 |
|---|---|---|
| `std/time` | 时钟运算与格式化 | [C] `VeraCompiler.ets:1314` |
| `std/math` | 数学辅助函数 | [C] `VeraCompiler.ets:1295` |
| `std/strings` | 字符串辅助函数 | [C] `VeraCompiler.ets:1346` |
| `std/sdk` | 只有一个函数 `call(target, params, mode, handler): int`：intent 与 SDK 目标 | [C] `VeraCompiler.ets:1390-1395`、[D] `docs/intent-call-contract.md` |
| `std/gfx` | 图形构造器，以及传给 `ui.Surface` 的 `gfx.Pointer` | [C] `VeraCompiler.ets:1402-1425`、`VeraGfx.ets` |
| `std/scene` | `ui.World` 使用的 thing、event 与 pose | [C] `VeraCompiler.ets:1441-1455`、`VeraScene.ets`、`VeraPhysics.ets` |

`std/sdk.call` 支持两种目标形式，靠目标字符串区分：intent 地址（`bundle/module/ability[/IntentName]`，即用 `/` 分成三段或四段），或 SDK 索引条目（用点分隔）。编译器会用**离线构建的静态索引**校验 SDK 目标（`isValidSdkTarget`，[C] `VeraCompiler.ets:4`、`:2273`），因此模型编造的目标会在编译期报错，而不是在运行期静默失败。intent 参数值则不再做类型检查，因为带类型的 intent 目录已经退役（[C] `VeraCompiler.ets:1368-1389` 的注释记录了这一取舍）。

### 2.6 纯度、Effect、Trap 与限制

* `view` 在每次状态变化后都会重新执行，因此必须保持纯函数。它运行期间，宿主拒绝一切 effect：`UiHostEnvironment.effectsAllowed` 在 `renderView` 中为 false，只在 handler 周围短暂为 true（[C] `VeraUi.ets:461-470`、`VeraPreview.ets:1092-1100`、`:2236-2246`）。
* handler 请求平台能力时，只会把一个 `HostEffect`（平台调用请求）放进队列；handler 返回后，宿主才清空队列执行（[C] `VeraUi.ets:440-460`、`VeraPreview.ets:2296-2325`）。
* 运行期陷阱（trap）带有错误码（`R0001`、`R0015`、`R0017`、`R0021` 等）。渲染器会捕获它们，显示 `Action error:`/`View error:`，并停止该程序的计时器（[C] `VeraInterpreter.ets:47`、`VeraPreview.ets:2236-2295`）。
* VM 对每次 `execute` 强制 5,000,000 步的预算（[C] `VeraInterpreter.ets:141`、`:184-185`）；视图解码器把嵌套深度限制在 8 层（[C] `VeraUi.ets:1028`）。

---

## 3. 编译器与字节码

### 3.1 流水线

`compileVeraSource(source, sourceName, options)` 是唯一的编译入口（[C] `VeraCompiler.ets:3426-3435`）：

```ts
let app = new Parser(source, sourceName).parse()
let model = new Analyzer(app, options).analyze()
let module = new BytecodeCompiler(model).compile()
let result = new CompileResult(serializeVbc2(module))
result.handlers = handlersOf(model)
result.unreadFields = unreadStateFields(app)
```

* **词法与语法分析**（`Parser`，[C] `VeraCompiler.ets:612-1519`）：手写的、会记录诊断并做错误恢复的递归下降解析器。
* **语义分析**（`Analyzer`，[C] `VeraCompiler.ets:1520-2560`）：名称解析、类型检查、从目录生成的外部模块签名、handler 角色检查、widget 契约检查、`sdk.call` 目标检查。错误以 `CompileError` 抛出，内部携带 `Diagnostic[]`（[C] `VeraCompiler.ets:390-410`），随后由生成循环回传给模型。
* **字节码编译器**（`BytecodeCompiler`，[C] `VeraCompiler.ets:2561-2920`）：源码中的每个函数都会生成一个栈式函数，支持局部变量、捕获单元（cell）、跳转、闭包和类构造。
* **序列化**：VBC2 是 JSON 形式 `["VBC2", entries, functions]`；每个函数序列化为 `[name, parameterCount, localCount, isAsync, instructions, lines]`（[C] `VeraCompiler.ets:2921-2967`）。

![图 3 —— 编译器流水线：源码 → 语法分析 → 语义分析 → 字节码编译 → VBC2 → VM；诊断会回传以驱动重试](figures/3-compiler.svg)

*图 3 —— 编译始终发生在手机上。程序运行之前，分析器已经检查了类型、目录签名、handler 角色和 `sdk.call` 目标。*

### 3.2 指令集

`Instruction` 的字段是 `{op, value, numValue, boolValue, slot, name, module, operator, target, count, awaited, classIdentity, fields, functionName, captures}`（[C] `VeraInterpreter.ets:66-84`）。VM 共执行 **31 个操作码**（[C] `VeraInterpreter.ets:186-458`；由 `encodeInstruction` 编码，`VeraCompiler.ets:2921-2958`）：

`push-number`、`push-int`、`push-string`、`push-boolean`、`push-null`、`load-local`、`store-local`、`load-capture`、`store-capture`、`load-function`、`load-external`、`pop`、`duplicate`、`unary`、`binary`、`jump`、`jump-if-false`、`call`、`return`、`make-array`、`array-push`、`array-pop`、`length`、`string-symbols`、`ensure-not-null`、`load-index`、`store-index`、`make-object`、`load-field`、`store-field`、`make-closure`。

这是一个紧凑、不做优化的编译器。它的目标不是吞吐量，而是让小程序能够安全、快速、可重试地执行。

---

## 4. 虚拟机

`VirtualMachine`（`VeraInterpreter.ets:133`）是一个实现直接的栈式解释器：

* 从模块建立函数表；`execute(entry, args)` 创建 `Frame` 并运行（[C] `VeraInterpreter.ets:163-171`）；
* 每个栈帧（frame）都有操作数栈、以 `Cell` 表示的局部变量（因此闭包可以共享可变槽位）、捕获单元（cell）、程序计数器和步数计数器（[C] `VeraInterpreter.ets:106-156`）；
* 值类型包括 `VeraNumberValue`、`VeraStringValue`、`VeraBooleanValue`、`VeraNullValue`、`VeraArrayValue`、`VeraObjectValue`（类 identity + 字段映射）、`FunctionValue`、`ExternalFunctionValue`（[C] `VeraInterpreter.ets:13-45`）；
* 外部函数通过 `HostEnvironment` 分发；`EmptyHostEnvironment` 会拒绝一切调用（[C] `VeraInterpreter.ets:60-64`）；
* `encodeRuntimeValue`/`decodeRuntimeValue` 负责状态序列化（[C] `VeraInterpreter.ets:485-553`），`deserializeVbc2` 读取存档的字节码模块（[C] `VeraInterpreter.ets:554`）。

VM 中**没有**任何 ArkUI 对象、socket、计时器或时钟。时间、随机数以及所有平台访问都是宿主环境提供的外部函数（`std/time`、`std/sdk`、`std/gfx`、`std/scene`）。正因如此，同一份字节码既能在应用里运行，也能在冒烟测试运行器和宿主检查里运行。

---

## 5. 生成流水线

### 5.1 模式与配置

`GeneratePage` 在三种模式之间循环（[C] `GeneratePage.ets:853`、`SettingsStore.ets:87-89`）：

| 模式 | 模型位置 | 由谁编写源码 |
|---|---|---|
| `deepseek`（云端） | 任意 OpenAI 兼容的 `/chat/completions` 端点 | 模型编写；手机编译 |
| `local` | 通过 llama.cpp 在进程内运行 Qwen2.5-Coder-3B-Instruct Q4_K_M | 模型编写；手机编译 |
| `server` | 通过 HTTP 访问 `vera-server` | 服务器返回源码 + VBC2 |

配置从不编译进程序。它通过启动参数传入，并保存在 `{filesDir}/vera/settings.json`：`deepseekKey`/`cloudKey`、`apiBase`、`apiModel`、`typesafeKey`、`exaKey`、`reasoningEffort`、`jevProxy`、`veraServer`（[C] `SettingsStore.ets:86-176`、`EntryAbility.ets:95-340`、[D] `CLAUDE.md`）。如果 UIAbility 是由其他应用启动的，这些仅限开发使用的参数会被忽略——否则这个被导出（exported）的 UIAbility 就会成为被其他应用借道的跳板（confused deputy）；相关逻辑见 [C] `EntryAbility.ets:95-114`、`components/LaunchTrust.ets`。

### 5.2 提示词组装

* `entry/src/main/resources/rawfile/vera-skill.txt`（317 行）是主提示词，其中留有 `{{UI_CATALOG}}` 和 `{{UI_TOOL_NOTE}}` 两个拼接点（[C] `vera-skill.txt:61-62`）。
* `GeneratePage.loadResources` 会加载它，同时加载 `vera-surface-skill.txt` 和 `vera-world-skill.txt`（[C] `GeneratePage.ets:933-951`）。
* 当由模型编写完整程序时，目录可以按需求裁剪：`selectUiForPrompt` 提供 `full`、`phrases`（先由 LLM 列出 UI 需求，再逐条在 `VeraUiIndex` 中做 embedding 检索）和 `prompt`（整条需求作为一次 embedding 查询）三种方式（[C] `VeraUiSelect.ets:1-60`）。选出的集合还会经过 `selectUiComponents` 做闭包补全；提示词中会加入 `UI_TOOL_NOTE`，告诉模型可以查询未列出的组件（[C] `VeraUiSelect.ets:25-31`）。
* 最终的系统提示词由 `skillText.replace('{{UI_CATALOG}}', describeCatalogForPrompt(selected))` 得到（[C] `GeneratePage.ets:1395`）。
* 精修时会前置请求历史（`modelRequestHistory`，[C] `GeneratePage.ets:542-551`）。

提示词本身就是语言与设计契约：只输出源码；`AppState`/`init`/`view`/handler 的结构；状态不可变、`view` 必须纯；精修与修复规则；受限语法（只能用 `===`、没有三元运算符、`let` 必须标注类型、不允许 `++`、箭头函数、`switch`、展开或解构）；以及 `std/time`、`std/math`、`std/strings` 的参考说明（[C] `vera-skill.txt:1-120`）。UI 目录在第 61 行拼接进去；视觉组合部分要求模型只使用目录中的组件、样式和图标，或使用发现工具（[C] `vera-skill.txt:63-120`）。

### 5.3 云端引擎

`DeepSeekEngine` 使用 Bearer key，向 `{baseUrl}/chat/completions` 发起流式 SSE 请求（[C] `DeepSeekEngine.ets:10-25`、`:1159`）。请求体包含 `model`、`messages`、`stream: true`、`stream_options.include_usage`、temperature 和 `max_tokens`（[C] `DeepSeekEngine.ets:1199-1240`）。

请求格式由配置的端点与模型决定（`SettingsStore.isDeepSeek`，[C] `SettingsStore.ets:342-345`）：DeepSeek 原生请求携带 `thinking: {type: enabled|disabled}` 和 `reasoning_effort`；其他 OpenAI 兼容提供方在开启思考时使用 `reasoning_effort`，对不需要思考的快速辅助调用（side call）则发送 `enable_thinking: false`（[C] `DeepSeekEngine.ets:1209-1237`）。正因如此，同一个应用无需重新构建，就能面向 `api.deepseek.com`、dashscope 的 `deepseek-v4.1-flash-1017` 以及 `glm-5.2`。

引擎向模型提供以下工具：`find_sdk_function`、`find_intent_function`、`find_ui_component`，以及配置了 Exa key 时的 `web_search`（[C] `DeepSeekEngine.ets:214-242`）。一次生成尝试内部可以包含多轮工具调用；当轮次预算耗尽时，引擎会强制发起一次关闭工具的最终请求，以免丢掉已有答案（[C] `DeepSeekEngine.ets:104-110`、`:756-825`）。辅助调用（计划、组件需求、section 内容）会记录为 `SideCall`，供指标界面使用（[C] `DeepSeekEngine.ets:136-151`、`:607-618`）。

本地引擎复用同一套 `GenerateRequest` 结构，但通过 llama.cpp NAPI 调用，并使用 GBNF 语法（`vera.gbnf`）和 Qwen 聊天格式（[C] `LlamaEngine.ets:99-206`）。服务端（server）模式完全跳过生成：它把提示词（或精修请求）POST 出去，接收源码 + 字节码（[C] `GeneratePage.ets:1414-1550`）。

### 5.4 发现：intent、SDK 函数与组件

* **SDK 目标**：`VeraSdkIndex` 与随包索引（`rawfile/sdk-index.json`、`sdk-embeddings.bin`）配合；`find_sdk_function` 只返回那些在 `VeraSdkBackend.ets` 中有适配器的目标（[D] `docs/sdk-backend-500.md`；[C] `VeraSdkIndex.ets`）。
* **Intent**：`VeraIntentCatalog.ets` 中的条目，以及 `VeraIntentRegistry` 读取的*设备注册表*（`loadRegistry`），并配有逐 intent 的摘要/embedding（`intent-summaries.json`、`intent-embeddings.json`）；`find_intent_function` 会合并目录与设备证据（[C] `VeraIntentRegistry.ets:130-353`、`DeepSeekEngine.ets:214-232`）。
* **UI 组件**：`VeraUiIndex` 基于组件的 embedding 文本（[C] `VeraUiCatalog.ets:770-790`）。
* Embedding 由 **EmbeddingGemma-300M Q4_K_M**（约 236 MB）通过 llama.cpp NAPI 产生，首次使用时从 Hugging Face 下载（[C] `VeraEmbeddings.ets:1-70`）。所有调用方都把“模型缺失”当作“退回关键词检索”，而不是错误（[C] `VeraEmbeddings.ets:30-38`；[D] `docs/embeddings-benchmark.md`）。

### 5.5 路由：surface → agent → 整屏

`buildScreen`（[C] `agent/VeraBuildRoute.ets:164-193`）就是整套策略：

1. **Surface 路由**（`buildSurface`，[C] `agent/VeraBuildRoute.ets:164-176`）：可能属于游戏、玩具或绘画类应用的请求会先由一次模型调用分类（`surface` = whole/part/none）；如果判定为 whole-surface，就在单个 `ui.Surface` 上写完整程序，编译、逐个触发 handler 执行、交互试跑（play，240 帧），最多修复两次，然后要么正式交付，要么报告为未构建（not built）（[D] `docs/agent.md:13-52`；[C] `VeraSurfacePlay.ets`、`VeraSmoke.ets`）。
2. **Agent**（`runAgent`，[C] `agent/VeraAgent.ets:133`）：需求计划（`NeedsPlan`）、向用户提问、由一次 Jev 调用决定使用现成部件（parts）还是目录区块（sections）（`buildChooseRequest`/`composeNeeds`，[C] `NeedsChoose.ets:99`、`:377`）、Align（`agent/AgentAlign.ets`）、section 填充（`SectionFill.ets`）、槽位与能力声明（slots/claims，`agent/AgentClaims.ets`），以及由模型补写的空位（holes）（`agent/AgentHole.ets:112`、`agent/AgentCustom.ets:400`）。每一段由模型写出的代码都会编译、冒烟测试（逐个触发 handler），并由 Jev 对照需求判断是否完成；失败会修复并重试，最多两次，最后再以开启思考（thinking）的方式尝试一次（[D] `docs/agent.md:145-231`）。
3. **整屏空位（whole-screen hole）**（`writeWholeScreen`，[C] `agent/VeraBuildRoute.ets:60`）：当 agent 没有构建成功时，把整个计划当作一个 section 写出。
4. **未构建（not built）**：给出明确的结果与原因；Generate 界面会显示它（[C] `VeraBuildRoute.ets:27-34`、`GeneratePage.ets:1260-1325`）。

![图 4 —— 生成路径：组合优先、surface 与整屏；最终都汇聚到设备端编译、冒烟/交互试跑检查、修复和交付](figures/4-generation.svg)

*图 4 —— 三种得到程序的方式，共用同一道验证关口。组合优先的界面可能完全没有模型手写程序；surface/游戏或失败的 agent 最终会得到一份手写程序；所有程序都在设备上编译和检查。*

Jev 既可以是 TypeSafe System One（`api.typesafe.ai/v1/systemone`，[C] `JevSelector.ets:36`），也可以是进程内的 **Jev proxy**：后者用配置好的云端模型回答同一形状的问题，每个问题发一次聊天调用，读取模型给出的字母及其 logprob 作为 choice/confidence（[C] `JevProxy.ets:1-35`、`:462`；`SettingsStore.useJevProxy`，[C] `SettingsStore.ets:245-264`）。

### 5.6 组装、检查与重试循环

* 组合器的 **parts**（输入、数字、时钟、列表、effect）与目录的 **sections** 都采用同一种 block 格式（`FragmentSpec`：状态字段、handler、view、tokens）（[D] `docs/agent.md:138`；[C] `VeraTemplates.ets`、`VeraLayouts.ets`、`VeraHoles.ets`）。
* 当正式交付的界面可以完全由计划重建时，会保留一份**组合记录**（composition record）（[C] `VeraComposition.ets:69`、`:260`）；有了它，新增、删除、替换、移动这类请求无需模型即可完成（`tryStructuralEdit`，[C] `GeneratePage.ets:2093-2150`；`editComposition`，`VeraComposition.ets:551`）。
* `settleProgram` 会编译、启动、绘制、运行所有 handler，并用 SEARCH/REPLACE 编辑修复，最多两次（[C] `agent/AgentRepair.ets:57`；`VeraSmoke.ets`）。每个正式交付的程序都要经过它。
* 在模型写程序的路径里，`runAttempt` 在手机上编译、运行 `smokeRun`，并把诊断回传给模型，最多 `MAX_RETRIES`（3）次尝试；修复可以要求以编辑形式完成修复，而不是整篇重写（[C] `GeneratePage.ets:1579-1808`；`VeraRepair.ets`）。失控的回复会在 32,768 个输出 token 处截断（`DEEPSEEK_GENERATION_MAX_TOKENS`，[C] `DeepSeekEngine.ets:56`）。

### 5.7 精修

`doRefine`（[C] `GeneratePage.ets:2071-2091`）按顺序选择：

1. 对组合式界面做结构化编辑（不需要模型；[C] `GeneratePage.ets:2093`）；
2. 对在 `ui.Surface` 上绘制的程序做 surface 编辑（`editSurfaceProgram`，`agent/AgentSurfaceEdit.ets`；[C] `GeneratePage.ets:2195`）：模型返回编辑，随后对结果做交互试跑，并继续通过编辑完成修复；
3. Make widget 的仅 widget 写入（`writeWidget`，`agent/AgentWidget.ets:73`；[C] `GeneratePage.ets:2268`），再用 `spliceWidget` 拼回已保存的程序；
4. 否则进入通用模型精修，以上一次编译成功的源码为基准（[C] `GeneratePage.ets:2152-2194`）。

### 5.8 指标与运行日志（PR #55）

页面维护两套指标：**累计型**的 `metricTotals` 供 Metrics 标签页和已保存版本使用（`runs`、`attempts`、tokens、USD），以及**单次运行**的 `runMetrics` 和 `runModelCalls`，供只追加的 run log（运行日志）使用（[C] `GeneratePage.ets:523-525`、`:650-678`）。`finishMetrics` 在运行进入终态后，通过 `VeraRunLog.appendRunLog` 写入一条 JSONL 记录（[C] `VeraRunLog.ets:15-66`）；日志写入失败永远不会影响生成流程。`modelCalls` 在模型请求的边界处计数：每次 `callModel`、工具往返、每个辅助 `SideCall`、每次 selector 调用（宿主的 `askJev` 被包装）、每次结构化 `selectEdit`，以及 server 的 `/compile` 请求（[C] `GeneratePage.ets:642-676`、`:1552`、`:1463`、`:1275`、`:2114`、`:2212`、`:2280`）。这正是 PR #55 评审与 §8 设备验证的主题。

### 5.9 模型编写代码的质量与性能保障

系统并不保证生成的程序一定正确。它保证的是：未经检查的程序不会被交给用户。对模型手写的代码——surface 程序、写出的 section、整屏兜底——有五道防线。

| 防线 | 具体做法 | 代码位置 |
|---|---|---|
| **约束模型输入** | 语言刻意做小，UI 词汇也是封闭的。surface/3D 编写器会拿到专用指南，其中逐字保留了一份完整示例；组件目录也会先裁剪到它被允许使用的范围。surface 指南明确列出了试跑时必须满足的限制。 | `vera-surface-skill.txt`（219 行，含 194 行完整示例）、`vera-world-skill.txt`、`AgentSurface.ets:192`、`:27` |
| **编译期拦截** | 每条模型回复都会先解析，再按组件目录和静态 SDK 索引做类型检查；handler 角色、widget 契约、`sdk.call` 目标，以及 section 可调用的手机目标，都会被拦在执行之前。 | `VeraCompiler.ets:3426`、`AgentCustom.ets:360` |
| **交付前先运行** | `smokeRun` 负责启动和绘制：每个 `ui.Surface` 都要绘制一遍，每个 `ui.World` 都要构建一遍，每个 handler 调用两次；节点少于 2 个判为空白，trap、失控 handler 和 widget 损坏都会被捕获。随后对 surface 做 240 帧交互试跑（脚本化的点按与拖动），world 在物理模拟下试跑 600 帧。写出的 section 还要由 Jev 逐项对照 need，判断是否完成。 | `VeraSmoke.ets:21,60`、`VeraSurfacePlay.ets:20,106`、`VeraWorldPlay.ets:26`、`AgentCustom.ets:400` |
| **修复有次数上限** | surface/3D：最多写两次（第二次开启 thinking），每次最多两轮 SEARCH/REPLACE 修复。section：最多询问 7 次、编辑 3 轮，检测截断和重复回复；最后开启 thinking 再试一次，token 预算最多放宽到 3 倍。整程序最多尝试 3 次。 | `AgentSurface.ets:282`、`AgentRepair.ets:57`、`AgentCustom.ets:31-48`、`GeneratePage.ets:69,1579` |
| **预测并限制运行成本** | 每帧在手机上的耗时由 VM 步数和 shape 数量预测；试跑的 surface/world 必须满足帧预算，超出预算会被退回修复。生成过程本身也受 token、工具调用轮次和尝试次数上限约束。 | `VeraBudget.ets:14-23,93`、`DeepSeekEngine.ets:56` |

**这些限制在指南中写得很明确。** surface 指南规定了程序结构（`draw`、`onFrame`、`onPointer`）、360×640 画布、逐帧状态的不可变更新、碰撞与控制的写法，以及试跑时必须满足的运行限制：约 **200 个运动物体**、每帧约 **1,500 个 shape**、右上角留空、控件放在拇指够得到的位置、不做逐像素计算（`vera-surface-skill.txt:55-56`）。world 指南规定以米为单位，刚体最多 300 个（约 100 个自由刚体就足够），并且只有状态变化时才重建 world，绝不逐帧重建。主提示词规定程序结构、状态不可变和受限语法；本地生成还会用 GBNF 语法（`vera.gbnf`）约束解码，但语义仍由编译器检查。

**运行阶段的检查有明确规则。** `smokeRun` 会把每个 handler 调用两次；某个 handler 在人为构造的值上陷入 trap 时，会跳过它继续检查，但启动或绘制时 trap、界面空白、handler 失控或 widget 损坏都会直接判为失败（`VeraSmoke.ets:21,60`）。surface 试跑持续 240 帧（每帧 16 ms），按脚本先点按中部，再沿底部拖动，然后点按右侧，最后从中部拖过；遇到 trap、surface 空白、有帧处理函数却毫无变化，或点按后仍不启动，都会失败。当这个 surface 只是屏幕里的一个 scene 时（`pressButtons` 为 true），如果手指操作没有带来任何变化，就依次按下界面上最多 6 个按钮，每个按钮后再跑 120 帧（`VeraSurfacePlay.ets`）。world 试跑另有 13 个专用修复码（P0002–P0014），加上共享的 P0001（过慢），覆盖“相机看不到内容”、重叠、离开世界、不运动或不静止、结果未被读取、轨道相交、物体过小、卡住、穿过障碍、区域不可达以及没有 travel（移动）等情况（`VeraWorldPlay.ets:36-48`）。section 编写器还会请 Jev 判断 section 是否完成了每个 need：Jev 判断为未完成的 need 会再问一次，模型明确拒绝的 need 会变成一条提示，只完成一部分的 section 会带着提示交付，而不是悄悄丢掉需求（`AgentCustom.ets:400`、`AgentHole.ets:112`）。

**运行性能靠预测，而不是靠猜。** `VeraBudget.ets` 把每帧耗时建模为 `3.6 ms + 0.31 µs × VM 步数 + 4 µs × 绘制的 shape 数`，并用手机上的八个程序校准，误差约 2 ms。试跑的 surface 中位帧耗时必须低于 **12 ms**，world 的事件处理与重建必须低于 **8 ms**。程序能跑但太慢，会收到 `P0001` 修复要求（“少画 shape，或少做每帧的工作”）——这正是指南给出的建议。手机上实测的砖块游戏为 **50–56 fps**，每帧的程序执行与绘制耗时 **8–9 ms**（`docs/agent.md:49`）。

**这套机制不保证什么。** 它不保证语义正确：Jev 读的是代码而不是实际行为，所以游戏规则仍可能出错，而所有检查都通过；`docs/agent.md:126` 记录了一个轮盘赌赔付的 bug。整屏空位是验证证据最少的路径（121 条基准提示词中没有一条由整屏交付，`docs/agent.md:248-260`）：它有同样的检查，但实测证据少于 surface 路由（16–33 秒、0–1 轮修复，`docs/agent.md:39-52`）。另外，帧模型是在一台手机上校准的，换设备就需要调整常量（`VeraBudget.ets:1-12`）。

---

## 6. 设备端执行与渲染

### 6.1 宿主应用结构

`EntryAbility.onCreate` 初始化存储、form 绑定、组件目录文件、电源键探针，并应用可信的启动参数（[C] `EntryAbility.ets:50-115`）；随后窗口阶段加载 `pages/AppShell`（[C] `EntryAbility.ets:555`）。`AppShell` 是一个 `Navigation` 栈，目标包括 `library`（`Index`）、`project`（`ProjectPage`）、`runner`（`RunnerPage`）、`generate`（`GeneratePage`）、`chat`/`chatList`、`apps`、`widgetBind`、`settings`（[C] `pages/AppShell.ets:14-69`）。`RunnerPage` 为已保存版本承载 `VeraPreview`，并传入持久化键（[C] `pages/RunnerPage.ets:1-45`）。

### 6.2 启动一个程序

`VeraPreview.load`（[C] `components/VeraPreview.ets:680-715`）依次完成：

1. `deserializeVbc2(vbc2)` → `BytecodeModule`；
2. 用全新的 `UiHostEnvironment` 构造 `new VirtualMachine(module, host)`；
3. 如果 stamp 匹配，则恢复保存的状态（`restoreState`）；否则执行 `vm.execute('init')`；
4. `renderView()`：`vm.execute('view', [state])` → `decodeVeraUi` → reconcile 到 live tree（实时树）。

`decodeVeraUi` 只遍历节点实际携带的 `VeraObjectValue` 字段，填充带类型的 `VeraUiNode`（[C] `VeraUi.ets:1019-1120`，节点模型见 `:17-88`）。嵌套深度上限为 8；节点类型与样式的校验在此处以及编译器中完成。

### 6.3 三棵树与 ArkUI 协调

ArkUI 之所以重绘，是因为它观察的对象字段被写入，而不是因为整棵树被替换。因此 VERA 使用三棵树（该设计在 [D] `docs/architecture.html` 的 "Why there are three trees" 中也有图示）：

1. **VM 的视图树**——每帧都是新的 value object，用完即丢；
2. **解码后的普通树**（`VeraUiNode[]`）——每帧新建，用于决策；
3. **被观察的 live tree（实时树）**（带 `@Trace` 字段的 `LiveNode`，[C] `components/VeraLiveTree.ets:25-40`）——跨帧存活；`reconcile` 把新值逐字段写入，ArkUI 只重绘它正在观察的部分（[C] `VeraPreview.ets:209-230`、`:1092-1145`）。

这三棵树是渲染器自己的数据结构，不是 ArkUI 的能力。ArkUI 提供的是观察机制（`@ObservedV2`/`@Trace`）以及组件、布局与绘制流水线；把新的解码树与持久树比较并写入变化字段，是 VERA 自己的 `reconcile`（`components/VeraLiveTree.ets:205`）。

![图 5 —— 每帧的三棵树：VM 树与解码树都会被重建并丢弃；@Trace 的 LiveNode 树跨帧存活，并被逐字段写入](figures/5-three-trees.svg)

*图 5 —— 渲染器为什么需要自己的一棵树：ArkUI 在观察对象被写入时重绘，而不是在接受替换时重绘。若替换节点而不是写入字段，VM 仍然正确，但屏幕会停留在旧帧。*

`build()` 由 ArkUI 调用，渲染器从不主动调用 ArkUI 去渲染（[C] `VeraPreview.ets:2449`）。`renderNode` 及其分支把每种 node kind（节点类型）映射到 ArkUI 组件；渲染器维护一份显式的 **65 个 node kind** 清单，在挂载时与 `catalogKinds()` 比对，一旦缺少分支就报告（[C] `VeraPreview.ets:607-627`）。这道漂移防线保证：组件目录新增组件时，不会出现“能编译却画不出来”的空白区域。

计时器、旋转与 motion 动画、3D 帧都独立于视图树协调：ticker 以程序自己给定的 id 作为身份，而不是按位置识别；spin 只是装饰，由宿主推进，而不是通过状态转换驱动（[C] `VeraPreview.ets:725-790`）。

### 6.3.1 组件映射：每种节点类型对应一个分支

`renderNode`（`VeraPreview.ets:3606`）是一条按 `LiveNode.kind` 分派的 if/else 链，共 65 个分支，对应组件目录中的 65 种节点类型。每个分支都直接创建真实的 ArkUI 组件并设置 ArkUI 属性；渲染器并不另建一棵“虚拟 ArkUI 树”，组件实例、布局和像素都归 ArkUI 所有。

| VERA 节点类型 | ArkUI 组件 | 这样选择的原因 |
|---|---|---|
| `column`、`row` | `Column`、`Row`、可换行的 `Flex` | 包含 `cell`/`card` 的行按权重分配子项宽度；其余行用 `Flex` 换行，避免控件被挤出右边缘（`:3642-3674`） |
| `card` | `Column` | 主题填充、边框、圆角、阴影；在行内使用 `layoutWeight(1)` |
| `scroll` | `Scroll` + `Column` | `maxHeight: 420`、自动滚动条、顶部对齐 |
| `grid` | 带百分比宽度的换行 `Flex` | ArkUI 的 `Grid` 需要显式高度，而生成树的高度由内容决定（`:4981`） |
| `adaptivecolumns` | `Flex` 换行 + 实测宽度 | 子项宽度由 `onAreaChange` 重新计算 |
| `layers`、`transform` | `Stack`、`Stack` + `transform` | 叠放顺序与姿态 |
| `apptheme` | `Column` | 绘制页面背景 |
| `text`、`hero`、`header`、`section` | `Text`、`Column` | 字号、字重、颜色和渐变来自主题 |
| `listgroup`、`listitem` | `Column`、`Row` | 分组统画一个边框/圆角和分隔线，组内行透明 |
| `button`、`cell` | `Button`（Capsule）、`Column` + `onClick` | 触发 handler |
| `field` | `TextInput` | 提交时才提交编辑，不是每敲一个字都提交；用 `fieldGeneration` 作为 key 以便重建 |
| `toggle`、`checkbox`、`slider` | `Toggle(Switch)`、`Checkbox`、`Slider` | slider 拖动时持续派发，拖动结束才持久化 |
| `select` | `Row` + `bindMenu` | 使用系统浮层菜单，而不是始终铺开的选项行 |
| `tabs` | 按钮 `Row` + `Scroll` 面板 | 一次只显示一个面板；嵌套滚动会交还给页面 |
| `progress`、`progressring` | `Progress(Linear)`、`Progress(Ring)` | 原生进度绘制 |
| `timer`、`spinner` | `TextTimer`、`LoadingProgress` | 动画由 ArkUI 自己运行，不需要宿主计时器 |
| `divider`、`spacer` | `Divider`、`Blank` | |
| `surface` | `Canvas` + `CanvasRenderingContext2D` | 由程序自行绘制（§6.3.3） |
| `world` | `Component3D(SceneOptions)` + 背景 `Canvas` | ArkUI 的 3D 场景组件，物理在宿主侧 |
| `canvas`、`path` | 缩放到 100 单位坐标系的 `Stack`、`Path` | 矢量绘制，path 使用 SVG 命令 |
| `image` | `Image` | `ImageFit.Contain`，或带说明的占位框 |
| 未知类型 | `Text` 错误提示 | 显示可见错误，而不是留白 |

### 6.3.2 布局：ArkUI 负责测量，主题决定尺寸与间距

普通内容的位置不由渲染器计算；ArkUI 的布局引擎负责测量和摆放。渲染器只决定用哪个组件、设置哪些属性。

* **主题 token。** `ResolvedTheme` 保存调色板、字号、圆角、内边距、间距和控件高度；六种预设各填一套，深色版本跟随系统设置（`watchDarkMode`，`:654`）。`densityPad`/`densityGap` 把 `compact`/`spacious`/`joined` 等样式名映射为主题数值；`containerFill`、`toneFill`、`textInk`、`buttonFill`/`buttonInk` 把色调名映射为颜色。
* **结构性常量留在渲染器里。** 画布带、图片框、滚动区域能有多高，属于“怎样适配手机”，而不是“看起来怎样”，因此这些数字是 `VeraPreview` 中的常量，不放进主题。
* **Flex 规则。** 包含 cell/card 的行用 `Row` 并按权重分配宽度，棋盘和成对统计卡才能等宽；其余行用 `Flex(wrap)`，控件换行而不是被裁掉；行内文字会收缩（`flexShrink(1)`）并限制在行宽内；网格单元使用 1:1 宽高比；有填充的 section 用 `calc(100% - 2×pad)` 加外边距，让填充从屏幕边缘缩进。
* **嵌套滚动。** 程序位于根 `Scroll`；`scroll` 节点增加一个有高度上限的 `Scroll`；`tabs` 面板有自己的 `Scroll`，并使用 `NestedScrollMode.SELF_FIRST`，面板滚到底后页面还能继续滚。snackbar 画在单独的覆盖 `Column` 中，其高度由 `onAreaChange` 测量。
* **实测宽度。** `adaptivecolumns` 和 sparkline 的折线从 `onAreaChange` 读取实际宽度；根节点更新 `viewportWidth`（以 1 vp 为阈值避免抖动），列数据此适配。
* **ForEach 的 key。** 子项以 `index:kind` 为 key：位置让保留组件继续读取同一个 live node，kind 让节点类型变化时 ArkUI 重建分支。柱状图的每个柱以数值/高度/标签为 key（0 高度的柱子也必须更新），tab 面板以当前选中项为 key，输入框以 generation 为 key。

### 6.3.3 绘制、动画与输入

* **原生绘制。** 文本、按钮、输入框、进度等由 ArkUI 直接绘制；渲染器只从主题取颜色、字体、边框、圆角和阴影。
* **Surface 绘制。** `ui.Surface` 是真实的 ArkUI `Canvas`（`:5301`）。每次绘制都在 VM 中执行 `draw(state)`，解码返回的 `gfx.Shape[]`，再由 `paintGfx` 把程序的 360×640 单位适配到实测盒子（`gfxFit` 计算缩放与偏移，并裁剪到 surface 内）；背景默认是主题背景，除非 surface 样式为 `clear`。只有可见的 surface 才绘制；有运动部件播放时，用一个短定时器重绘。
* **帧循环。** surface 带帧处理函数时，渲染器以 `displaySync.DisplaySync` 启动 60 fps（范围 30–120），失败则回退到 16 ms 定时器（`:1370-1395`）。每帧把经过的毫秒数（上限 100）交给帧处理函数，绘制所有 surface，每 100 ms 刷新一次视图，每 5 s 保存一次状态。帧处理函数可以排队平台 effect，`draw` 不可以；一旦 trap，循环停止，而不是每秒重复 60 次。
* **矢量绘制。** `canvas` 节点把子项从 100×100 坐标系缩放到实测边长；`path` 使用 ArkUI `Path` 和 SVG 命令。独立的 `Path` 缩放到 240 vp 高的区域，并由宿主的 `@Trace` 角度旋转；canvas 内的 path 不再单独缩放，以保留各自的位置和大小。sparkline 的折线、网格、面积和圆点是由实测坐标生成的 `Shape`/`Path`，柱状图的柱子则是按 `layoutWeight` 均分的 flex 列。
* **3D。** `ui.World` 是带 `SceneOptions` 的 ArkUI `Component3D`（`:5334`），背后叠一层绘制天空、星点和辉光的 `Canvas`；物理和刚体更新在宿主侧，组件接收用于相机/投掷手势的触摸。
* **动画。** `motion` 与 `transform` 的姿态是 `@Trace` 字段，通过 `rotate`、`scale`、`translate` 和 `opacity` 应用；spin 每 50 ms 推进共享角度，motion 每 33 ms 推进时钟；`TextTimer` 和 `LoadingProgress` 由 ArkUI 原生播放；section 以 280 ms 的透明度/位移过渡进入。
* **输入。** ArkUI 回调（`onClick`、`onChange`、`onSubmit`、`onTouch`）进入 dispatcher。`PanGesture` 配合 `onGestureJudgeBegin`，在程序接受手指时让 surface/world 接住拖动，页面不会在下面滚动。输入框提交时提交编辑，slider 在拖动结束时持久化；其他动作都按 §6.4 执行 handler、重绘、保存并清空 effect 队列。

### 6.4 输入、状态与持久化

ArkUI 的点击或输入变化会调用 `handleAction`/`handleStringAction`/`handleBoolAction`（[C] `VeraPreview.ets:2053-2070`），随后进入 `dispatch`（[C] `VeraPreview.ets:2236-2295`）：

1. 将 `effectsAllowed` 设为 `true`；
2. `vm.execute(action, [state, payload])`——执行一个 handler；
3. 将 `effectsAllowed` 设为 `false`；
4. 如果状态发生变化：`renderView()`（view → decode → reconcile）；
5. 持久化状态（通过 `ProjectStore.saveState` 原子替换，[C] `ProjectStore.ets:143-171`）；
6. 清空并执行排队的 effect。

输入框编辑会做防抖，并按顺序处理；如果 handler 中途陷入 trap，它排队的 effect 会被丢弃，因为程序从未真正提交到那个状态（[C] `VeraPreview.ets:2274-2295`）。保存的状态通过 stamp（标记）与程序绑定，因此当精修改变了状态形状时，会从干净状态开始，而不是在第一次字段访问时陷入 trap。

![图 6 —— 运行循环：view → decode → reconcile → ArkUI；点击执行 handler，随后 effect 入队，答案以普通 dispatch 返回](figures/6-runtime-loop.svg)

*图 6 —— 一个循环，一条分支。handler 内发起的平台调用在它返回后才执行，结果仍从与点击相同的 dispatcher 回到程序。*

### 6.5 Effect：intent、SDK 适配器与 Calendar

handler 中的 `std/sdk.call` 会变成一个 `HostEffect {kind:'sdk', fn:'call', target, params, mode, resultHandler}`（[C] `VeraUi.ets:440-460`）。宿主先显示确认弹窗（发送之前把目标和参数展示给用户；[C] `VeraPreview.ets:2335-2465`），然后执行 `runEffect`（[C] `VeraPreview.ets:2423-2447`）：

* **intent 形式的目标**交给 `runRawIntent` → `insightIntentDriver.execute`（[C] `VeraIntents.ets:65`）；
* **sdk 形式的目标**在 `VeraSdkBackend.ets` 中有对应适配器时走真实适配器，否则返回一个明确的 stub（占位实现）结果；
* Calendar 操作直接使用 Calendar Kit（`VeraCalendarSdk.ets`），因为它是公开能力，不需要 system-intent 签名（[D] `docs/architecture.html`，"Intents are gated by signature, the calendar is not"）。

适配器不必沿用原生签名：它可以通过 `sdkContract` 给出自己的参数、返回类型和说明，`find_sdk_function` 展示的正是这份契约（[C] `VeraSdkContracts.ets:19-22`、`DeepSeekEngine.ets:272-285`）。相机就是当前的例子。目标名是 `CameraKit.PhotoOutput.capture`，但适配器用系统相机选择器（`cameraPicker.pick`）实现，而不是自行搭建 `PhotoSession`：在验证机上，只有 `PhotoOutput` 的会话会接受 `capture()`，但在没有预览 surface 时始终不会回调 `photoAvailable`。选择器负责取景器、快门和确认；宿主把返回的媒体 URI 复制到 `{filesDir}/vera/photos/`，再把沙箱内的 `file://...` URI 交回程序，`ui.Image` 可直接显示（[C] `VeraSdkBackend.ets:213-260`、`:1384-1386`）。`ohos.permission.CAMERA` 是 user_grant 权限，带 reason 声明，并在第一次拍照时请求（[C] `module.json5:69-73`、`VeraPermissions.ets:36-63`；[E] §8.5 的设备弹窗）。

`ui.Camera` 是选择器在应用内的对应物：一个真正的 ArkUI `XComponent`，由 `VeraCamera` 支撑；它在 surface 上启动带 `PreviewOutput` 的 CameraKit `PhotoSession`，随组件出现/消失而启动/停止，快门拍下一张 JPEG 后把沙箱文件 URI dispatch 给 handler（[C] `VeraCamera.ets`、`VeraPreview.ets` 的 camera 分支）。这台设备通过 `photoAssetAvailable`（而不是 `photoAvailable`）交付拍摄结果；宿主先把媒体资源复制进 `{filesDir}/vera/photos/`，再返回 URI。该组件与其他组件一样是一行目录条目，因此编译器、提示词和渲染器会一起获知它（[C] `VeraUiCatalog.ets:183-191`）。相机 need 由固定 section（`cameraCaptureFragment`）填充，而不是让模型编写，这样就不会与屏幕自己的列表或时钟冲突（[C] `VeraTemplates.ets:4010-4045`、`agent/AgentHole.ets`）。两条路径都由同一个 CAMERA 授权把关。

答案会以普通 dispatch 的形式回到程序指定的 handler，内容可能是目标的 JSON、字面量 `"ok"`、`"declined code=N"`，或 `"error N: ..."`。判断成功的唯一正确方式是否定式判断（[D] `docs/intent-call-contract.md:90-140`）。

### 6.6 Surface、3D 与动画

* `ui.Surface` 通过 `std/gfx` 绘制：程序返回一组 shape，`paintGfx` 负责绘制；手机端 Canvas 与宿主端 SVG 证明共用同一个绘制器（painter）（[C] `VeraGfx.ets`、`GfxPaint.ets`；[D] `CLAUDE.md` 的 "Where the pieces are" 中 VeraGfx 一行）。surface 可见时每帧运行 frame handler（帧回调）；被覆盖或因滚动离开视口时停止运行或不绘制（[D] `docs/agent.md:75-78`）。
* `ui.World` 是 3D 场景：`VeraScene`（pose、path、event）、`VeraPhysics`（Jolt 刚体）、`VeraWorld3D`/`VeraWorldPlay`（play code P0011–P0014）（[C] `VeraScene.ets`、`VeraPhysics.ets`、`VeraWorldPlay.ets`；[D] `CLAUDE.md`）。物理在独立线程上以两阶段步进运行（`phys_stepper.h`；[D] `CLAUDE.md`）。
* Motion 与 transform 动画预设由宿主驱动；程序也可以用 `spinPeriodMs` 让一个 `ui.Path` 旋转（[C] `VeraUiCatalog.ets:167` 的 Path 行；`VeraPreview.ets:780-900`）。

### 6.7 Widget 与 Form

`form_config.json` 声明了两张卡片：`widget`（项目启动器，2×2/2×4/4×4）与 `live`（某个项目的实时视图）（[C] `entry/src/main/resources/base/profile/form_config.json`）。`VeraFormAbility` 实现 `onAddForm`、`onUpdateForm`、`onFormEvent` 和 `onRemoveForm`（[C] `formability/VeraFormAbility.ets:8-60`）；`LiveFormService` 负责运行卡片，只有重绘成功后才提交，并按周期刷新（[C] `LiveFormService.ets:8-160`；[D] `docs/live-widget-proof.md`）。`VeraLiveWidget.WidgetSession` 运行 `widget(state)`，按卡片预算检查（深度、文本、命令、shape、计时器），再转换成卡片绘制的普通节点（[C] `VeraLiveWidget.ets:17-72`；`widget/CardView.ets`、`CardModel.ets`）。Make widget 只写 widget，再把它拼进已保存的程序（`spliceWidget`，[C] `agent/AgentWidget.ets:73`）。

### 6.8 存储布局

`ProjectStore` 使用 `{filesDir}/vera`（[C] `ProjectStore.ets:124-146`）：

```
{filesDir}/vera/
  index.json                     项目列表（id、name、icon、createdAt）
  <projectId>/<versionId>.json   版本：source、vbc2、prompt、origin、composition、metrics...
  <projectId>/<versionId>.state.json  保存的程序状态 + stamp（原子替换）
  settings.json                  key、base URL、model、server、flags（日志中脱敏）
  run-log.jsonl                  每次完成的运行一条 JSON 记录
  models/                        EmbeddingGemma（236 MB）、本地 Qwen（使用时的 ~1.9 GB）
```

一个 `Version` 保存源码、编译后的 VBC2、完整提示词、组合记录及其指标（[C] `ProjectStore.ets:35-66`）。应用从不记录 API 密钥（key）；界面上只会出现 `sk-...abcd` 这种形式（[C] `SettingsStore.ets:373-379`）。

### 6.9 Chat 与其他宿主界面

应用还有第二个生成入口：Chat（`ChatPage`、`VeraChat`、`ChatStore`）。它复用同一套引擎、提示词和路由：助手的回复可以把 `<<app: ...>>` 交给 widget 构建器，后者在 chat 的本次操作上下文中调用 `buildScreen`，并把生成的程序渲染在该条聊天消息中（[C] `pages/ChatPage.ets:22`、`:1083`；[D] `docs/chat-widget-verification.md`）。Settings 页面负责服务商/模型选择器和脱敏后的密钥显示；项目库（`Index`）、项目页（`ProjectPage`）和应用页（`AppsPage`）读取同一个 `ProjectStore`。

### 6.10 USB 网络（可选的宿主能力）

`UsbNetAbility` 是一个 VPN 扩展，`libusbnet.so` 在 tun 设备与电脑上的中继之间复制 IPv4 数据包（`usb-net.sh` 加上 gnirehtet 在 127.0.0.1:31416 的中继；手机通过 `hdc rport` 以 127.0.0.1:28416 访问它）。这项能力存在的原因是手机 Wi-Fi 可能很差；它默认关闭，需要用户在应用设置中确认后才会启动（[D] `CLAUDE.md` 的 "Internet through the computer"；[C] `usbnetability/UsbNetAbility.ets`、`vera/UsbNet.ets`、`entry/src/main/cpp/usbnet_tunnel.h`）。

---

## 7. 原生层与验证

### 7.1 原生模块

ArkTS 宿主之下有三个 C++ 模块（[C] `entry/src/main/cpp/CMakeLists.txt`）：

* `libllama.so` —— 供本地生成引擎与 embedding 模型使用的 llama.cpp NAPI（[C] `napi_llama.cpp`、`LlamaEngine.ets`、`VeraEmbeddings.ets`）。
* `libphys.so` —— 通过 NAPI 承载 Jolt Physics，为 3D world 提供刚体（[C] `napi_phys.cpp`、`VeraPhysics.ets`、`phys_stepper.h`）。
* `libusbnet.so` —— VPN 扩展使用的 USB 隧道（§6.10）（[C] `napi_usbnet.cpp`）。

llama.cpp 与 Jolt 的源码是可选的：缺少它们时，相应模块会退化为 stub（占位实现），应用会明确降级——embedding 检索与本地生成退回关键词检索/无模型，`physInit()` 返回 0（[C] `CMakeLists.txt`）。在本次验证的应用中，这两个模块都是 stub（§8.7）。

### 7.2 宿主验证

`tools/vera-harness/source-loader.js` 用 TypeScript 把 `.ets` 模块转成 CommonJS，并在 Node 下加载，同时为平台 kit 提供 stub（[C] `source-loader.js:1-80`）。约七十项检查覆盖编译器、VM、UI 解码、gfx、模板、组合、agent 的 plan/choose/align/hole、实时数据、widget 和物理。针对 run-log 语义，还用一个临时测试装置（harness）抽取了 `GeneratePage.ets` 中的真实指标方法并执行；结果见 §8。

## 8. 真实设备上的端到端验证

### 8.1 设备与运行环境

| 事实 | 值 | 证据 |
|---|---|---|
| 设备型号 | `SGT-AL10` | `[E] param get const.product.model` |
| 系统认证 | `OpenHarmony 7.0` | `[E] param get const.ohos.version.certified` |
| API 级别 | `26` | `[E] param get const.ohos.apiversion` |
| 软件版本 | `SGT-AL10 7.0.0.125(SP51DEMC735E123R3P1log)` | `[E] param get const.product.software.version` |

运行时配置为 dashscope 的 OpenAI 兼容端点、模型 `deepseek-v4.1-flash-1017`，并开启 Jev proxy。下面的运行全部通过应用自己的 Generate 界面用 `uitest` 驱动（提示词使用英文，这也是该界面的预期输入）。

### 8.2 运行 1 —— 组合路径（没有模型手写程序）

提示词（通过 `uitest` 以英文输入）：**“a packing checklist for a weekend trip”**。

hilog（[E]）：

```
VERA-T mark gen-start at=… chars=38
VERA-COMPOSE sketch ms=3197
VERA-COMPOSE ready.0 "A packing checklist … -> checklist {"choice":"checklist","confidence":1}
VERA-COMPOSE served composed: 0 inputs, 0 values, sections checklist; content: title=filled eyebrow=default supporting=default s1_items=7
```

设备端 run-log 记录（`{filesDir}/vera/run-log.jsonl`，[E]）：

```json
{"ts":1794966280907,"prompt":"a packing checklist for a weekend trip","mode":"deepseek",
 "provider":"DashScope","model":"deepseek-v4.1-flash-1017","path":"compose","compiled":true,
 "verdict":"Ready in 6.6 s","elapsedMs":6589,"attempts":0,"modelCalls":5,
 "inputTokens":3542,"cacheHitTokens":0,"outputTokens":292,"estimatedUsd":-1,"partial":true}
```

随后截取的屏幕截图显示：标题 **“Weekend Packing”**、副标题 “Tick off what goes in the bag”、一张包含 T-shirts/Sweater/Socks/… 行的 checklist 卡片，以及 “0 of 7 done” 一行。这说明组装出的程序确实经过设备端编译器编译、由 VM 执行，并作为原生 ArkUI 绘制出来。

这次运行也暴露了验证版本中预期内的能力降级：hilog 出现 `VERA-EMBED model unavailable: …`——llama.cpp 是 stub，embedding 模型下载失败，于是发现流程退回关键词检索；本次组合运行在无 embedding 的情况下仍然成功。

### 8.3 运行 2 —— 精修（模型写程序）

提示词：**“change the title to Weekend Packing List”**。

hilog：`VERA-T mark gen-compiled … attempt=1`。run-log 记录：

```json
{"ts":1794966367365,"prompt":"change the title to Weekend Packing List","mode":"deepseek",
 "provider":"DashScope","model":"deepseek-v4.1-flash-1017","path":"generate","compiled":true,
 "verdict":"Compiled successfully on attempt 1","elapsedMs":7325,"attempts":1,"modelCalls":2,
 "inputTokens":16033,"cacheHitTokens":0,"outputTokens":1242,"estimatedUsd":-1,"partial":true}
```

截图显示同一份 checklist，标题变为 **“Weekend Packing List”**，并新增一张进度卡片（“Packed 0 of 7 / Left 7 still to go”）。模型精修出的程序在设备上完成编译并渲染。

**这两条记录证明了什么**（对应 PR #55 的评审 要点）：

* 单次运行指标：记录 2 的 16,033 输入 token 和 7,325 ms 都是它自己的，而不是累计的 19,575 token / 13,914 ms；`modelCalls` 为 2，而不是 7；
* 终态：判定结果（verdict）都是最终结果（`Ready in 6.6 s`、`Compiled successfully on attempt 1`），`path`/`compiled` 与实际交付的程序一致；
* `modelCalls` 统计的是真实模型请求：组合运行为 5，精修为 2（一次结构化 selector 决策加一次模型编写），而不是 1。

### 8.4 运行 3 —— 上游合并之后

在合并上游 `main`（`6c70d37`，PR #56 world-3d）之后的代码树上，又运行了一次生成：**“a shopping checklist”**。

hilog：`VERA-COMPOSE sketch ms=1770`、`served composed … checklist … s1_items=8`。记录：

```json
{"ts":1794967982130,"prompt":"a shopping checklist","mode":"deepseek","provider":"DashScope",
 "model":"deepseek-v4.1-flash-1017","path":"compose","compiled":true,"verdict":"Ready in 4.9 s",
 "elapsedMs":4945,"attempts":0,"modelCalls":5,"inputTokens":3457,"cacheHitTokens":0,
 "outputTokens":185,"estimatedUsd":-1,"partial":true}
```

这也说明：本次合并的冲突解决（在保留上游 `host.worldGuide` 的同时保留 run-log 计数包装）没有扰乱已测量的流水线。

### 8.5 运行 4 —— 通过 SDK 适配器拍照

这次运行安排在前三次生成之后，使用同一台设备，专门验证生成界面依赖的 SDK 适配器。提示词是 **“a button that takes a photo with the camera and shows the photo”**，走组合优先路径。run log 记录：

```json
{"ts":1795070831609,"prompt":"a button that takes a photo with the camera and shows the photo",
 "mode":"deepseek","provider":"DashScope","model":"deepseek-v4.1-flash-1017","path":"compose",
 "compiled":true,"verdict":"Ready in 11.1 s","elapsedMs":11143,"attempts":0,"modelCalls":8,
 "inputTokens":51663,"cacheHitTokens":0,"outputTokens":731,"estimatedUsd":-1,"partial":true}
```

生成的界面标题为 **“Camera Snap”**，上面只有一个 **“Take a photo”** 按钮。点击后产生 `VERA-ACTION c_takePhoto` 与 `VERA-EFFECT sdk.call -> c_onPhoto`。相机功能第一次尝试时（在本次运行之前、适配器还在调试阶段）弹出过 CAMERA 权限弹窗——*“允许‘VERA’访问你的相机？”*，理由为 *“Take a photo when a generated app asks”*；授权之后，本次运行点击按钮直接打开带实时取景器的系统相机选择器，不再重复弹窗。确认拍摄后宿主日志为：

```
VERA-CAMERA saved file://com.vera.probe.dyn/data/storage/el2/base/haps/entry/files/vera/photos/1795070860397.jpg
```

`ls` 显示该路径下有一张 7,471,379 字节的 JPEG；随后截图显示照片已经出现在程序的 `ui.Image` 卡片里，并带有生成的 **“Take another”/“Clear”** 控件。这证明了完整链路：生成程序的 `sdk.call` 到达适配器，适配器打开平台相机 UI，真实照片回到应用沙箱，VERA 渲染器再把它当作普通 `ui.Image` 绘制出来。

设备上还记录了一处适配修正：如果把 `PickerProfile.saveUri` 指向沙箱文件并指望选择器直接写入，这个厂商版本会失败（`PickerFileWorkerService: saveImageToUri err: 13900012`，权限被拒绝）。因此适配器不设置 `saveUri`，而是取选择器返回的媒体 URI（选择器已授予读权限），由宿主自己复制到 `{filesDir}/vera/photos/`（[C] `VeraSdkBackend.ets:213-260`）。

### 8.6 运行 5 —— Exam Prep：生成应用内的实时预览

Exam Prep 启动需求要求一个拍摄复习材料并据此建立题库的工具。最初的构建拒绝实时预览（agent 规则把 camera 和 live feed 列为应用做不到的事），后一次则在界面上画了一个假的预览。加入 camera 组件和固定 camera section 后，同一提示词再次生成：计划保留 camera need，camera section 由宿主填充而不是模型编写，界面出现 **“Photograph — Use the live preview, then tap Capture”**。

设备启动了 1440×1080 的实时预览（`VERA-CAMERA started 1440x1080 photo=1440x1080`）。点击 **Capture page** 后：

```
VERA-CAMERA photo asset file://media/Photo/13/IMG_1795076917_010/IMG_20261119_162657.jpg
VERA-CAMERA saved asset /data/storage/el2/base/haps/entry/files/vera/photos/camera-1795076817724.jpg
VERA-CAMERAUI captured file://com.vera.probe.dyn/data/storage/el2/base/haps/entry/files/vera/photos/camera-1795076817724.jpg
```

文件是 1,696,832 字节的 JPEG，截图显示它出现在仍然运行的预览下方。这正是之前版本缺失的路径：生成的应用现在拥有应用内的实时相机画面，拍摄过程也不离开应用。题库本身仍需手动填写；把拍摄页面转换成问题（OCR）不属于该组件的范围。

### 8.7 已验证与未覆盖的内容

**设备上已验证：** 组合路径端到端（云端计划 → Jev proxy 选择 → 设备端组装 → 设备端编译 → VM → ArkUI）；模型精修路径端到端（云端程序 → 设备端编译 → VM → ArkUI，首次尝试即成功）；设备端 run log 中的单次运行指标、终态判定（verdict）与模型调用计数；渲染器的 65 种 node kind 清单与编译器保持一致；相机 SDK 适配器路径（生成的 `sdk.call` → 系统相机选择器 → 沙箱 JPEG → `ui.Image`，§8.5）；应用内实时相机路径（`ui.Camera` → CameraKit 预览 → `photoAssetAvailable` → 沙箱 JPEG → `ui.Image`，§8.6）。

**以下内容在本次运行中未被触发（如实说明边界）：**

* **服务端模式**（没有配置 `veraServer`）。
* **本地生成**——验证版本中缺少 llama.cpp 支持，因此本地生成不可用。
* **Embedding 检索**——运行时 EmbeddingGemma 模型不可用（`VERA-EMBED model unavailable`），使用了关键词回退。
* **Intent 与 Calendar effect**——§8.2–§8.4 的三个生成界面都没有这类控件，因此 `runRawIntent` 和 Calendar 适配器没有被调用。（相机 SDK 适配器与应用内 `ui.Camera` 预览已分别在 §8.5、§8.6 单独验证。）
* **3D/物理**——验证版本中缺少 Jolt 支持，因此物理运行在 stub 上。
* **桌面 widget**——这三次生成没有添加或刷新卡片。此后在修复 `ets/widgets.abc` 打包问题后已单独验证：桌面卡片能显示项目内容（例如 每日吃药 08:00、今天没有更多课程）（[D] `docs/live-widget-proof.md`；[E]）。
* **应用重启后的状态持久化**——未专门验证；其设计依据来自代码（`state.json` 的 stamp，[C] `ProjectStore.ets:143-171`）。

这些边界不影响核心结论：本次被测路径就是应用的主路径；以占位实现（stub）降级的能力，其行为也与设计描述完全一致。

---

## 9. 发现、文档漂移与风险

1. **设计确实是“在设备上”的。** 提示词在手机上组装，编译器和 VM 在手机上运行，界面是原生 ArkUI；被测路径中唯一的云端依赖是 chat-completions 模型（如果使用 TypeSafe，则还有 Jev；Jev proxy 可以把这一步也移到同一个云端模型）。这与仓库自己的描述（[D] `docs/architecture.html:154-179`）以及设备证据一致。
2. **组件目录—编译器—渲染器三角是最有力的不变量。** 65 个组件、65 个由目录生成的编译签名、65 个渲染器 node kind（挂载时检查）。新增一个组件就是增加一行目录条目再加一个渲染分支；编译器接口与提示词会自动跟上（[C] `VeraUiCatalog.ets`、`VeraCompiler.ets:1231`、`VeraPreview.ets:607-627`；[D] `CLAUDE.md`）。
3. **文档漂移是真实存在且被明确承认的。** `docs/vera-ui-architecture.md` 开头就声明它早于 `VeraPreview` 与 `std/intent`（[D] `docs/vera-ui-architecture.md:1-8`）。`docs/architecture.html` 写的是 38 种组件类型，描述的是 API 22 时代的测量；组件目录目前包含 65 个组件（[C] `VeraUiCatalog.ets:167`）。`README.md` 描述的是更早的测量产品。`docs/intent-call-contract.md` 声称字符串字面量无法转义引号，但当前词法分析器支持 `\n \t \\ \" \uXXXX`（[C] `VeraCompiler.ets:505-537`）——该文档关于 payload（负载）的建议仍然正确，词法层面的说法已经过时。`docs/agent.md`、`docs/std-ui.md` 和 `CLAUDE.md` 与代码一致；文中凡两者一致之处，以它们为准。
4. **可选的原生能力会明确降级。** 缺少 llama.cpp 或 Jolt 时，embedding 与本地生成不可用，3D 物理不产生刚体；应用会在状态行和日志里说明这一点。降级是刻意设计的，但一个降级后的应用仍然可能看起来“在正常工作”。
5. **边界很窄，这是设计使然，也有代价。** `std/sdk.call` 用带类型的 intent 参数换取了覆盖范围；编译器把这一点记录为可接受的代价（[C] `VeraCompiler.ets:1368-1389`）。Jev proxy 的校准注意事项记录在 `JevProxy.ets:30-35`。这些都是有意识的工程取舍，不是意外。
6. **指标与日志的语义现在是一致的。** PR #55 的修复把会话累计值与单次运行值分开，在快照前完成终态设置，并在边界处统计模型请求。§8 的设备记录就是证明；抽取真实方法执行的宿主测试装置（harness）（运行 1：3 次尝试 / 4 次模型调用 / 350 token；运行 2：1 / 1 / 100；会话累计仍为 4 / 2 / 450、模型为 “Mixed”）也在宿主侧确认了同一逻辑。

---

## 附录 A —— 关键行号索引

| 主题 | 参考 |
|---|---|
| 语言关键字 | `entry/src/main/ets/vera/VeraCompiler.ets:422` |
| 编译入口 | `VeraCompiler.ets:3426` |
| 由目录生成的编译器接口 | `VeraCompiler.ets:1231` |
| VBC2 格式 | `VeraCompiler.ets:2921-2967` |
| VM 类 / execute | `VeraInterpreter.ets:133`、`:163` |
| VM 操作码 | `VeraInterpreter.ets:186-458` |
| UI 节点模型 / 解码 | `VeraUi.ets:17`、`:1019` |
| Effect 队列 | `VeraUi.ets:440-470` |
| 目录 | `VeraUiCatalog.ets:167`（组件）、`:84`（样式）、`:703`（核心）、`:811`（提示词文本） |
| 主题预设 | `VeraTheme.ets:7` |
| 图标 | `VeraIcons.ets:39`（16 个） |
| 渲染 node kind / 漂移检查 | `VeraPreview.ets:607-627` |
| 渲染循环 | `VeraPreview.ets:1092` |
| Dispatch | `VeraPreview.ets:2236` |
| Effect 执行 | `VeraPreview.ets:2423` |
| 启动 | `VeraPreview.ets:680` |
| 生成入口 | `GeneratePage.ets:1188` |
| 路由 | `agent/VeraBuildRoute.ets:164` |
| Agent | `agent/VeraAgent.ets:133` |
| 需求计划 / choose | `NeedsChoose.ets:341`、`:99`、`:377` |
| Settle/repair | `agent/AgentRepair.ets:57` |
| 组合记录 | `VeraComposition.ets:69`、`:260`、`:551` |
| 云端引擎 | `DeepSeekEngine.ets:683`、`:1199`、`:214` |
| 本地引擎 | `LlamaEngine.ets:99` |
| 组件选择 | `VeraUiSelect.ets:34` |
| Embedding | `VeraEmbeddings.ets:1-70` |
| Intent 分发 | `VeraIntents.ets:65` |
| Intent 契约 | `docs/intent-call-contract.md` |
| 存储 | `ProjectStore.ets:124-171` |
| Run log | `VeraRunLog.ets:15-66`、`GeneratePage.ets:523-700` |
| Widget | `VeraLiveWidget.ets:17-72`、`formability/VeraFormAbility.ets:8-60` |
| 原生模块 | `entry/src/main/cpp/CMakeLists.txt` |

## 附录 B —— 证据命令（本次会话）

```bash
# 设备信息与 run log
hdc shell "param get const.product.model; param get const.ohos.version.certified; param get const.ohos.apiversion"
hdc shell "cat /data/app/el2/100/base/com.vera.probe.dyn/haps/entry/files/vera/run-log.jsonl"

# 通过 UI 驱动生成
hdc shell "uitest uiInput inputText 660 2354 \"a packing checklist for a weekend trip\""
hdc shell "uitest uiInput click 1170 1597"
hdc shell snapshot_display -f /data/local/tmp/after.jpeg
```

## 附录 C —— 证据质量说明

* 所有代码引用都在分析所用的提交上重新核对过；行号对该提交稳定，但后续编辑后可能移动。
* 三条 run-log 记录逐字引自设备；截图是运行后的真实画面。
* 当文档与代码不一致时，以代码为准，并在文中标注该文档已漂移。
* 本文刻意把**已验证**的行为（§8）与从代码路径推断、但未在设备上触发的**设计意图**（服务端模式、本地模型、intent、3D、widget）区分开来。