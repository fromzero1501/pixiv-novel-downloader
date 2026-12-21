import { invoke as tauriInvoke, convertFileSrc } from "@tauri-apps/api/core";
import { open, save } from "@tauri-apps/plugin-dialog";
import { listen } from "@tauri-apps/api/event";
import { HELP_DOC_CSS, HELP_DOC_HTML } from "./help-doc.js";
import "./styles.css";

const app = document.querySelector("#app");
// 版本号唯一手改源是 package.json 的 "version"：vite.config.js 把它注入成 __APP_VERSION__。
// 后面的兜底只在「没走 vite、直接拿源文件跑」时才会出现，正常情况下用不到。
const APP_VERSION = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "0.0.0";
/** 「所有作品」瀑布流一屏先画多少张，之后滚到底再追加这么多 */
const ALL_WORKS_PAGE = 60;
/**
 * 正文搜索一次最多要几篇命中（v1.3.34 起**不再限制**，传 null）。
 *
 * 原来是 200，和后端那个硬上限成对出现：命中多了就只给前 200 篇。现在后端不截断、
 * 前端靠分批渲染（每批 `ALL_WORKS_PAGE` 张）顶住渲染压力，所以这里传 null = 全要。
 * 留着这个常量是给「以后想临时限一下」的调用点用，默认不要动它。
 */
const TEXT_SEARCH_HIT_LIMIT = null;
/**
 * 正文搜索的历史词存哪儿、最多留几条（v1.2.15）。**必须定义在 `state` 之前** ——
 * `state.textSearchHistory` 初始化时就要用它，而 `const` 有暂时性死区：
 * 放后面的话那行会抛 ReferenceError，被 `loadTextSearchHistory` 自己的 catch 吞掉，
 * 表现就是「软件重开一次，历史全没了」（这个坑真踩过）。
 *
 * 不进 settings.json —— 那是「设置」，这只是一次次搜索攒下来的词；也不进 view-state。
 */
const TEXT_SEARCH_HISTORY_KEY = "collection-library:text-search-history";
const TEXT_SEARCH_HISTORY_LIMIT = 12;
/** 瀑布流哨兵的观察器。放在模块级而不是 state 里 —— state 是数据，它是 DOM 对象 */
let loadMoreObserver = null;
const state = {
  authors: [],
  activeAuthor: null,
  works: [],
  authorQuery: "",
  // 作者融合（v1.3.61）：当前作者组内的账号列表、最近一次重复扫描结果
  authorAccounts: [],
  dupReport: null,
  workQuery: "",
  /**
   * 「所有作品」自己那份搜索词（v0.3.68 从 workQuery 拆出来）：
   * 点作者名跳进作品库再返回时，能把离开前的搜索词还原回来。
   */
  allWorksQuery: "",
  searchField: "title",
  status: "all",
  authorFavoritesOnly: false,
  authorsStarredOnly: false,
  allWorksFavoritesOnly: false,
  /**
   * 配图筛选（v1.2.13）：`all` 不限 / `has` 有图 / `none` 无图。三个列表页共用一份。
   * 原来是「仅看带图版」三个布尔（作者页 / 所有作品 / 收藏夹各存一个）——「无图」这一档
   * 布尔表达不了，而且同一件事存三份迟早对不齐（`status` 早就共用一份了）。
   */
  imagesFilter: "all",
  serialLatestOnly: false,
  sort: "date_desc",
  /** 「所有作品」自己的排序（v1.3.40）：默认加入时间由新到旧；作者库/散篇仍用 sort。 */
  allWorksSort: "added_desc",
  bulkMode: false,
  selectedWorkIds: new Set(),
  /**
   * 作者库的批量选择（v1.3.18）：勾选作者＝导出他名下全部作品。
   * 和作品库那份各自独立 —— 两个页面不会同时在屏幕上，混用只会互相串。
   */
  authorBulkMode: false,
  selectedAuthorIds: new Set(),
  pendingConfirmation: null,
  // 「新建作品」预览里勾中的候选（v1.2.92）：预览 → 确认框 → 落库，中间要把它带着走
  pendingImport: null,
  // 「新建作品」预览正在拉数据（拉文件 / 跑相似度都要一会儿，防连点叠两层弹窗）
  importBusy: false,
  /** 等待用户选择"匹配角色 / 匹配标题"的操作意图 */
  pendingMatch: null,
  /** 常见角色名列表（按游戏分组） */
  characters: [],
  /**
   * 封面角色名匹配用的扁平索引（角色名 + 别名，长名在前）：启动时建一次，角色增删改后重建。
   * 匹配完全在前端做，卡片渲染才是同步的 —— 不然名字会「先空着再弹出来」。
   */
  characterIndex: [],
  /** 封面是否常显匹配到的角色名（作者作品库工具栏的开关，跟着视图状态一起存） */
  showCharacterNames: false,
  /** 设置里配的「完整版搜索网站」：选中标题右键时的搜索入口，启动时读一次、保存设置后刷新 */
  searchSites: [],
  /** 启动时读回来的整份设置（自动更新要不要跑得看它） */
  settings: null,
  /** 设置面板自动保存的防抖定时器：关弹窗时要抢在 DOM 被移除之前把改动落盘 */
  settingsSaveTimer: 0,
  /** 设置表单攒着未落盘的改动（v1.3.9：编辑期间不保存，失焦/关窗时凭它决定要不要写） */
  settingsDirty: false,
  /** 刚换过封面的作品 → 时间戳（v1.3.11）：同名覆盖换封面时给图片 URL 加缓存破坏参数，
      否则浏览器/WebView 拿缓存里的旧图，要退出重进才刷新（用户 2026-10-14 报的）。 */
  coverBusts: {},
  seriesView: null,
  seriesItems: [],
  /**
   * 作者作品库是从哪儿进来的（v0.3.68）：从「所有作品」点作者名进来时记 "allWorks"，
   * 这样左上角返回按钮回到「所有作品」，而不是默认的「作者库」列表。
   */
  authorReturnTo: null,
  homeView: "authors",
  allWorks: [],
  /**
   * 「所有作品」是瀑布流：一次只往 DOM 里塞 `allWorksShown` 张（v1.2.8）。
   * 库里一千四百多篇，一次铺完光卡片就够卡半天；数据本身还是整份拿回来的，
   * 所以各种筛选、排序的口径一点没变，只是「画多少张」受这个数字管。
   * 任何一次重新查询（改搜索 / 筛选 / 排序）都把它复位。
   */
  allWorksShown: ALL_WORKS_PAGE,
  /** 防抖用：正在追加下一页时不要再触发一次 */
  allWorksLoadingMore: false,
  /**
   * 作者作品库 / 收藏夹的分批渲染（v1.3.34）。
   *
   * 原来只有「所有作品」是分批的，这两页一次铺完 —— 收藏夹一般不大，作者库也就几百篇，
   * 所以一直没出事。但**正文搜索现在不再截断 200 篇**，作者作品库在正文结果态下可能
   * 一下要画上千张带片段的卡片，所以两页也接上同一套分批。
   * 任何一次重新查询（改搜索 / 筛选 / 排序 / 换词）都复位到第一屏。
   */
  worksShown: ALL_WORKS_PAGE,
  worksLoadingMore: false,
  collectionWorksShown: ALL_WORKS_PAGE,
  collectionWorksLoadingMore: false,
  /**
   * 正文搜索（v1.2.11；v1.3.14 起没有独立页面 —— 在哪个列表页搜就在哪儿出结果）。
   * 后端不建索引、每次现扫本地文件；结果放这里，由列表页结合当前筛选就地渲染。
   * `textSearchMeta` 是这一轮的扫描统计（扫了多少篇、用时多长）。
   */
  textSearchQuery: "",
  textSearchHits: [],
  textSearchMeta: null,
  textSearchRunning: false,
  /**
   * 正文搜索的历史词（v1.2.15）。存 localStorage、**不进 view-state 序列化** ——
   * 那是「我刚才界面长什么样」，这是跨会话攒下来的常用词，两码事。
   */
  textSearchHistory: loadTextSearchHistory(),
  /**
   * 历史下拉是否展开。**只切 `hidden`、不触发全页 render** ——
   * 展开动作发生在输入框聚焦时，一 render 焦点和刚打的字就全没了。
   */
  textSearchHistoryOpen: false,
  /**
   * 同义词（v1.3.39）：给「正文内容」搜索用。`enabled` 是总开关，`groups` 是一组组等价词。
   * 启动时从后端 app_settings 读一次；面板里改动即时落盘，随库备份走。
   */
  synonyms: { enabled: false, groups: [] },
  /** 同义词面板打开期间的可编辑副本（含还没填完的行），关面板即弃 */
  synonymDraft: [],
  /** 词库改过、还没按新词库重扫正文 —— 关面板时据此决定要不要重搜 */
  synonymsSearchStale: false,
  /** 还没算过字数的作品数（后台补算进行中时非 0，字数档那一行会提示） */
  wordCountPending: 0,
  syncTask: null,
  /**
   * 自动更新（v1.0.0 起）：`check_for_update` 的结果。有新版时左下角版本号会变成
   * 「↑ v1.0.1」按钮；`progress` 是下载进度（下载中才非空）。
   */
  update: null,
  /**
   * 手动点左下角版本号检查更新的进行态：按钮当场变「检查中…」并禁用。
   * 它只是给用户一个「点到了」的回执 —— 真正的探测在 `checkForUpdate()` 里。
   */
  updateChecking: false,
  updateProgress: null,
  updateDownloading: false,
  /**
   * 更新说明（Release 正文）的取回状态：`{ version, state: "loading"|"ready"|"error", title, notes, source, error }`。
   * 只在真的有新版时才去取 —— 没新版时一次请求都不发。
   */
  updateNotes: null,
  /** 卡片按下时的坐标：用来区分「点击」和「按住拖动选中文字」 */
  cardPressPoint: null,
  /** 单击打开文件前的短定时器句柄：双击选中标题里的词时会把它取消掉 */
  pendingCardOpen: 0,
  /** 右键按下那一刻卡片里选中的文字（浏览器随后会清掉选区，所以先拍下来） */
  cardSelectionText: "",
  /** 卡片「复制」菜单打开时的内容：点按钮时选区已经没了，只能靠这份快照 */
  copyPayload: null,
  /** 「我的收藏」页：收藏夹列表 / 当前打开的收藏夹 / 夹子里的作品 */
  collections: [],
  activeCollection: null,
  collectionWorks: [],
  collectionQuery: "",
  /** 收藏夹里默认按「什么时候收进来的」排，所以单独一个排序状态，不跟作者库共用 */
  collectionSort: "added_desc",
  /** 收藏夹选择器弹窗：正在改归属的作品 id + 已勾选的夹子 id */
  pickerWorkId: null,
  pickerSelected: [],
  authorPickerQuery: "",
  authorPickerWorkId: null,
  authorPickerBusy: false,
  /**
   * 「作者收藏夹」（v1.2.33）：和作品收藏夹**相互独立**的另一套夹子。
   * 作者卡上的星标＝这位作者在任意一个作者收藏夹里（`authors.starred` 是它的缓存位）。
   */
  authorCollections: [],
  activeAuthorCollection: null,
  authorCollectionAuthors: [],
  /** 作者收藏夹选择器弹窗：正在改归属的作者 id + 已勾选的夹子 id */
  authorPickerId: null,
  authorPickerSelected: [],
  /** 「浏览历史」页：`{ work, viewedAt, viewCount }` 列表 + 搜索词 */
  history: [],
  historyQuery: "",
  /**
   * 「稍后再看」（v1.2.20）：`{ work, addedAt }` 列表 + 搜索词。
   * `watchLaterIds` 是同一批作品的 id 集合 —— 卡片上那个书签按钮遍布七八个列表页，
   * 每张卡都要问一句「这篇在不在清单里」，所以启动时拉一次 id、增删时就地改这个 Set，
   * 不去每页都拉一遍完整条目。
   */
  watchLater: [],
  watchLaterQuery: "",
  watchLaterIds: new Set(),
  /**
   * 「主页打不开」的作者 id 集合（v1.2.21）。作者卡据此变灰 ——
   * 后端同步时发现主页 404 就落库，成功同步再清掉；这里只负责显示。
   */
  missingAuthorIds: new Set(),
  /** 「绑定为合集」时暂存的待绑定文件路径（v1.2.67） */
  pendingBundlePath: "",
  /** 系列作品页的搜索词（v1.2.70）：只搜系列名 */
  seriesQuery: "",
  /** 「合集自动匹配」找到的候选配对 `{seriesId, seriesTitle, file}`，一行一个（v1.2.76） */
  seriesMatchPairs: [],
  /** 合集索引（v1.2.68）：`workId -> 同属一个文件的其它作品`，用来挂「合集」徽标 */
  bundleIndex: new Map(),
  /**
   * 阅读状态筛选（v1.2.0）：`all` / `unread`（未读） / `reading`（在读，＝「继续读」清单）。
   * 三个列表页共用一份 —— 切页面还留着，比每个页面各存一份更好用。
   * v1.2.8 起显示在「高级筛选」面板里（工具栏那排按钮撤了）。
   */
  /**
   * 阅读状态多选（v1.2.40）：**空数组 = 不限**。可以同时选「未读」+「在读」，结果是并集。
   * 以前存的是单个字符串（`"unread"` / `"all"`），老筛选模板在 filterTemplatePayload() 里翻译。
   */
  readFilter: [],
  /** 作品详情弹窗正在展示的作品 id（null = 没开） */
  workDetailId: null,
  /**
   * 详情这篇的作品对象快照（开详情时存一份）。列表重查会把不再符合筛选的作品踢出去
   * （比如「完整版」筛选里把一篇设成预览版），详情就靠这份快照继续画下去。
   */
  detailWorkSnapshot: null,
  /** 详情弹窗里那篇作品当前所在的收藏夹 id（打开时查一次，改完刷新） */
  detailCollectionIds: [],
  /** 详情弹窗里「阅读版」文件的落盘路径（没有就空串，那一行不显示） */
  detailReadingPath: "",
  /** 详情弹窗的简介是不是展开着。默认折叠 —— 简介动辄上千字，全铺开把下面的内容顶没了 */
  detailSynopsisOpen: false,
  /** 刚刚在详情里加过标签 → 重画后把焦点还给标签输入框，方便连着敲下一个 */
  detailTagFocus: false,
  /** 批量「加入收藏夹」弹窗里勾中的收藏夹 id */
  bulkCollectionIds: [],
  /** 批量「移出收藏夹」弹窗里勾中的收藏夹 id */
  bulkRemoveCollectionIds: [],
  /**
   * 高级筛选（v1.2.7）：评分与字数在前端过滤（列表本来就是整份拉回来的），
   * 收藏夹过滤要走后端 —— 一篇作品在哪些夹子里是关系数据，前端手里没有。
   * 三个状态「作者作品库」和「所有作品」共用一份。
   */
  /**
   * 评分多选（v1.2.40）：空数组 = 不限。
   * 注意档位本身是**重叠**的（5 星也满足「3 星及以上」），多选＝命中任意一档。
   */
  ratingFilter: [],
  /** 字数多选（v1.2.40）：空数组 = 不限。档位是互斥区间，多选就是并集 */
  wordsFilter: [],
  /**
   * 图片张数多选（v1.3.60）：空数组 = 不限。
   * 跟「配图」那一行不是一回事 —— 那行看 `hasImages` 这个手动开关，这行看实际张数 `imageCount`。
   * 档位之间重叠（15 张也满足「5 张以上」），多选＝命中任意一档。
   */
  imageCountFilter: [],
  collectionFilter: 0,
  filterPanelOpen: false,
  /** 「待补完整版」工作台：全量缺口（含作者名，前端按作者归并） / 当前按处理状态筛的档 */
  missingFull: [],
  missingFullFilter: "todo",
  /** 待补完整版第二层：点进去的那位作者（null = 还在作者卡这一层） */
  missingFullAuthorId: null,
  /**
   * 待补完整版第二层的「批量标记」模式（v1.2.9）：作者名下有二十篇缺口时，
   * 一篇篇点「已找过·没有」是四十次点击。开了这个模式卡片上出现勾选框，
   * 顶上给一排「标为已找过·没有 / 标为不打算补 / 恢复未处理」。
   * 选中的 id 和批量操作共用一份 `selectedWorkIds`（切页会清）。
   */
  missingFullBulk: false,
  /** 「筛选模板」（v1.2.9）：存下来的筛选条件，侧栏点一下回到同一条件 */
  filterViews: [],
  /** 设置页「自动备份」那段列出来的备份文件 */
  backups: [],
  /**
   * 「Pixiv 收藏」页（v1.2.27）：把我 Pixiv 上收藏的小说镜像到这儿显示。
   *
   * `work` 非空 = 本地库里有这篇（后端按 `pixiv_novel_id` **精确匹配**现算，每次进页面重算）；
   * 为空 = 本地没有，只显示灰封面 + 标题 + 作者名，不下载正文。
   */
  pixivBookmarks: [],
  pixivBookmarksQuery: "",
  /** `all` / `inLibrary`（本地已有） / `missing`（本地没有） */
  pixivBookmarksFilter: "all",
  /** 上次刷新收藏列表的时刻（RFC3339）。空串 = 从没刷过 */
  pixivBookmarksFetchedAt: "",
  /** 正在刷新收藏列表（防重复点击，页面上也要显示「更新中…」） */
  pixivBookmarksUpdating: false,
  /** 「更新后自动下载新增收藏」（v1.3.41）：默认开；只在手动点「更新」时生效 */
  pixivAutoDownload: true,
  /**
   * 更新的实时进度（来自后端的 `pixiv-bookmark-progress` 事件）。
   * `null` = 没在更新。形状 `{ total, current, title }`，`total` 为 0 表示还没数出总数。
   */
  pixivBookmarksProgress: null,
  /**
   * 上一次更新失败的原因（空串 = 没出错）。
   * 自动更新是静默的、失败只写 console —— 不留痕的话用户看到的只是「收藏页空着」，
   * 完全不知道刚才那轮出了错。这一行就是给那种情况准备的。
   */
  pixivBookmarksError: "",
  /**
   * 「散篇」入口卡上的两个数（`{ workCount, authorCount }`）。
   * 散篇 = 下作品时给陌生作者**自动**建的落脚点，作者库里不画它们的卡。
   */
  straySummary: { workCount: 0, authorCount: 0 },
  /** 散篇页当前列出的作品 */
  strayWorks: [],
  strayQuery: "",
  /** 正在把收藏里「本地没有的」作品下到散篇（防重复点击） */
  bookmarkDownloading: false,
  /** 「从 Pixiv 收藏新增作者」弹窗里的可勾选清单（打开弹窗时才去拉） */
  bookmarkAuthorOptions: [],
};

const previewAuthors = [{ id: 1, name: "雾海档案", aliases: "雾海|档案屋", homepage: "https://www.pixiv.net/users/16208053", avatarPath: "D:\\头像\\雾海.png", notes: "", previewDir: "D:\\预览", purchasedDir: "D:\\已购", matchThreshold: 70, workCount: 48, purchasedCount: 19, imagesCount: 6, favoriteCount: 7, newCount: 3, starred: true }, { id: 2, name: "Mori", aliases: "", homepage: "", avatarPath: "", notes: "", previewDir: "", purchasedDir: "", matchThreshold: 70, workCount: 126, purchasedCount: 52, imagesCount: 14, favoriteCount: 16 }, { id: 3, name: "远野", aliases: "远野老师", homepage: "", avatarPath: "", notes: "", previewDir: "", purchasedDir: "", matchThreshold: 70, workCount: 33, purchasedCount: 8, imagesCount: 2, favoriteCount: 4 }];
// 第 1 篇故意绑 .epub **且带字数**（v1.2.97 起这个组合是重点）：EPUB 算出字数后
// 卡片上要显示成「4380字 EPUB」—— 字数和格式名**同时**在，不是二选一。
const previewWorks = [{ id: 1, title: "（插画附+改编图文）～希儿&布洛妮娅", releaseDate: "2025-10-05", previewPath: "", coverPath: "", purchasedPath: "D:\\已购\\希儿.epub", wordCount: 4380, favorite: true }, { id: 2, title: "夏日短篇集", releaseDate: "2025-09-20", previewPath: "", coverPath: "", purchasedPath: "", wordCount: 4380, favorite: false }, { id: 3, title: "旧城的信", releaseDate: "2025-08-18", previewPath: "", coverPath: "", purchasedPath: "D:\\已购\\旧城的信.txt", wordCount: 20750, favorite: false }, { id: 4, title: "月色图文辑", releaseDate: "2025-07-09", previewPath: "", coverPath: "", purchasedPath: "", favorite: true }];

// 瀑布流（v1.2.8）在预览里没法验：就 4 篇，翻页永远触发不到。
// `window.__previewWorkScale = N` 把这 4 篇整体复制 N 份（id 与标题都错开），
// 专门用来喂「再加载」看行为；默认 1 份＝和原来完全一样。
/**
 * 预览作品池。`window.__previewWorkScale = N` 会把 4 篇原样复制 N 份（id 错开、
 * 标题加「·第 N 册」），用来验瀑布流翻页、批量操作这类「篇数太少跑不到」的路。
 * 复制出来的那份**缓存住**：不缓存的话每次都新建对象，mock 里改完的状态下一轮就没了
 * （批量标记会表现成「命令发出去了、一篇都没变」）。
 */
let previewWorkPoolCache = null;
function previewWorkPool() {
  const scale = Math.max(1, Math.trunc(Number(window.__previewWorkScale)) || 1);
  if (scale === 1) return previewWorks;
  if (previewWorkPoolCache && previewWorkPoolCache.scale === scale) return previewWorkPoolCache.list;
  const list = Array.from({ length: scale }, (_, copy) => previewWorks.map((work) => (copy === 0 ? work : { ...work, id: work.id + copy * previewWorks.length, title: `${work.title} ·第${copy + 1}册`, favorite: false }))).flat();
  previewWorkPoolCache = { scale, list };
  return list;
}

/**
 * 「Pixiv 收藏」页的预览数据（v1.2.27）：三种卡各来一份 ——
 * 本地有、本地没有（灰封面）、以及「Pixiv 已删但本地还留着」。
 * 用的是预览作品池里**同一个对象**（不是复制），这样点开详情改状态能回写。
 */
function previewBookmarks() {
  const pool = previewWorkPool();
  const local = pool.slice(0, 3).map((work, index) => {
    const author = previewAuthors[index % previewAuthors.length];
    if (work.authorId === undefined) { work.authorId = author.id; work.authorName = author.name; }
    return {
      novelId: work.pixivNovelId || `preview-${work.id}`,
      title: work.title,
      userId: author.homepage.split("/").pop() || "16208053",
      userName: author.name,
      coverPath: "",
      isMasked: index === 2,
      work,
    };
  });
  const missing = [
    // 这几个字段是那一趟收藏请求白拿的（tags / publishDate / series / textCount），
    // 灰卡上要显示它们 —— 预览数据得跟真机同形，否则无头校验验的是另一个形状。
    { novelId: "27784467", title: "本地还没下载过的收藏（只展示）", userId: "123771005", userName: "某位作者", coverPath: "", isMasked: false, tags: ["纯爱", "校园", "R-18"], publishDate: "2026-05-02T00:13:13+09:00", seriesId: "", seriesTitle: "", seriesOrder: 0, textCount: 32157, work: null },
    { novelId: "27195463", title: "另一篇本地没有的收藏", userId: "123771006", userName: "另一位作者", coverPath: "", isMasked: false, tags: ["奇幻"], publishDate: "2026-03-11T10:20:00+09:00", seriesId: "999", seriesTitle: "某部长篇", seriesOrder: 3, textCount: 8820, work: null },
  ];
  return [...local, ...missing];
}

/** 散篇页的预览数据：拿两篇本地作品冒充散篇作品（作者是被自动建档的那种）。 */
function previewStrayWorks() {
  return previewWorkPool().slice(0, 2).map((work, index) => ({
    ...work,
    authorId: 900 + index,
    authorName: index ? "散篇作者乙" : "散篇作者甲",
  }));
}

previewWorks.forEach((work, index) => {
  work.tags = ["Pixiv|小说", "短篇|日常", "小说|悬疑|长篇|都市|完结", "插画|图文"][index];
  work.pixivNovelId = ["26410188", "26521963", "26410189", ""][index];
  work.imageCount = [4, 0, 0, 0][index];
  // 个人元数据 / 简介 / 字数（v1.2.7）：给足各档取值，无头验证才测得到筛选边界
  work.rating = [5, 0, 4, 0][index];
  work.readState = [2, 0, 1, 0][index];
  work.synopsis = ["这是一个用于验证简介搜索的片段", "", "旧城的信：写信的人一直在等回音", ""][index];
  // 第 4 篇（唯一还缺完整版的另一篇）预置成「不打算补」：
  // 三个状态在预览里各有样本，验证「切档」时也能看出区别
  work.needFullState = [0, 0, 0, 2][index];
  // 处理时间（v1.2.8）：第 4 篇标成「3 天前」，正好验相对时间的渲染
  work.needFullMarkedAt = index === 3 ? new Date(Date.now() - 3 * 86400000).toISOString() : "";
  // 完整版不是 txt（EPUB / HTML…）才叫「阅读版」，卡片上显示格式名 ——
  // 判据和 Rust 侧 `populate_work_display_info` 的 `extension != "TXT"` 是同一条。
  // v1.2.97：EPUB 即使有字数也照样带 fileFormat（后端给，前端拼成「4380字 EPUB」）。
  work.fileFormat = ["EPUB", "", "", ""][index];
  if (work.wordCount === undefined) work.wordCount = 0;
});

// 验证脚本要在页面加载后改这几篇的字段（比如把处理时间调成 40 天前看日期分支），
// 和 `__previewWorkScale` 一个用途：预览数据在模块作用域里，不挂出来就够不着。
window.__previewWorks = previewWorks;
// 作者库同理：预览里只有 3 位作者，一屏就放完了 —— 而「换页后视口该回到最上方」
// 这条得先让上一页滚得动才验得出来，验证脚本靠它把作者池撑大（v1.2.19）
window.__previewAuthors = previewAuthors;

// 同步结果也要能在验证脚本里改：默认 mock 返回一个「什么都没干成」的空结果，
// 而「失败原因 / 疑似限流 / 无新作品」这几条分支只有拿到特定返回才走得出来（v1.2.20）。
// 置成一个函数即可让它接管 `sync_pixiv_novels` 的返回。
window.__syncMockResult = null;

/**
 * mock 里的「搜索范围 → 待匹配文字」，和 Rust 侧的 `search_match_clause` 保持同一套规则，
 * 否则无头验证会跟真机行为对不上。
 */
const mockSearchText = (work, field) => {
  const title = work.title || "";
  const synopsis = work.synopsis || "";
  const tags = work.tags || "";
  if (field === "tags") return tags;
  if (field === "series") return work.seriesTitle || "";
  if (field === "title_synopsis") return `${title} ${synopsis}`;
  if (field === "title_synopsis_tags") return `${title} ${synopsis} ${tags}`;
  return title;
};
/**
 * 预览里那两档**要查库**的筛选（收藏夹 / 配图），规则跟 Rust 侧那几段 SQL 一模一样。
 *
 * 收藏夹：0 = 不限、-1 = 任意收藏夹、正数 = 指定夹子（真机是一段 EXISTS 子查询）。
 * 配图：`all` 不限 / `has` 有图 / `none` 无图。
 * 这两个条件在后端是拼进 SQL 的，mock 里不照着写一遍，无头验证就会「本地过、真机不过」。
 */
function mockFilterPass(work, collectionId, imagesFilter) {
  const picked = Number(collectionId || 0);
  const owned = work.collectionIds || [];
  if (picked === -1 && !owned.length) return false;
  if (picked > 0 && !owned.includes(picked)) return false;
  if (imagesFilter === "has" && !work.hasImages) return false;
  if (imagesFilter === "none" && work.hasImages) return false;
  return true;
}
// mock 的「问过 Pixiv 了，作者就是没写简介」名单（对齐后端的 works.synopsis_checked=1）
const mockNoSynopsis = new Set();
// 「我的收藏」与「浏览历史」在浏览器预览里的假数据（真数据是 SQL 出来的）
const previewCollections = [
  { id: 1, name: "我的收藏", createdAt: "2026-09-01T00:00:00+00:00" },
  { id: 2, name: "短篇向", createdAt: "2026-09-10T00:00:00+00:00" },
  { id: 3, name: "待读", createdAt: "2026-09-14T00:00:00+00:00" },
];
previewWorks[0].collectionIds = [1, 2];
previewWorks[1].collectionIds = [];
previewWorks[2].collectionIds = [3];
previewWorks[3].collectionIds = [1];
previewWorks.forEach((work) => { work.favorite = (work.collectionIds || []).length > 0; });

/**
 * 「作者收藏夹」（v1.2.33）预览数据：和作品收藏夹平行的另一套夹子。
 * 成员挂在作者的 `authorCollectionIds` 上（真机是 author_collection_authors 关联表）。
 */
const previewAuthorCollections = [
  { id: 1, name: "关注的画师", createdAt: "2026-09-01T00:00:00+00:00" },
  { id: 2, name: "小说区", createdAt: "2026-09-12T00:00:00+00:00" },
];
previewAuthors[0].authorCollectionIds = [1];
previewAuthors[1].authorCollectionIds = [1];
previewAuthors.forEach((author) => {
  author.authorCollectionIds = author.authorCollectionIds || [];
  author.starred = author.authorCollectionIds.length > 0;
});
// 历史时间按「今天 / 昨天 / 3 天前」算出来，浏览器预览里分组标题才稳定
const previewDayAt = (offsetDays, hour, minute) => { const moment = new Date(); moment.setDate(moment.getDate() + offsetDays); moment.setHours(hour, minute, 0, 0); return moment.toISOString(); };
const previewHistory = [
  { workId: 1, viewedAt: previewDayAt(0, 9, 20), viewCount: 4 },
  { workId: 3, viewedAt: previewDayAt(-1, 21, 5), viewCount: 2 },
  { workId: 4, viewedAt: previewDayAt(-3, 17, 40), viewCount: 1 },
];
// 稍后再看（v1.2.20）：同样是「存 workId，出口时再挂作品对象」。
// 预置两条 —— 一条是「本来就在清单里」（卡片按钮该是实心的），一条不在，
// 这样浏览器预览里两头状态都看得到。
const previewWatchLater = [
  { workId: 2, addedAt: previewDayAt(0, 8, 10) },
  { workId: 4, addedAt: previewDayAt(-2, 20, 30) },
];
// v1.3.43：标成已读 / 打分 > 0 时后端会删掉稍后再看记录，预览里也跟着删。
const dropPreviewWatchLater = (workId) => {
  const index = previewWatchLater.findIndex((entry) => entry.workId === workId);
  if (index >= 0) previewWatchLater.splice(index, 1);
};
window.__previewWatchLater = previewWatchLater;
previewWorks.forEach((work, index) => { work.seriesId = index < 2 ? "demo-series-1" : ""; work.seriesTitle = index < 2 ? "雾海档案短篇系列" : ""; });
// v1.2.96：系列目录在预览里也要是**内存可变**的（新建 / 重命名 / 删除当场见效），
// 所以不能再像以前那样把 list_series 写死成常量。
let previewSeries = [
  { id: "demo-series-1", title: "雾海档案短篇系列", workCount: 2, purchasedCount: 1, previewCount: 1, coverPath: "", maxOrder: 3, readCount: 1, gapOrders: [2] },
];
// 无头脚本要往系列列表里注入"第二个系列"来测「更换系列」，暴露一手（同 __previewWorks 的做法）
window.__previewSeries = previewSeries;

// 浏览器预览用的筛选模板（真数据在 filter_views 表里）。预置一条是为了让
// 「打开模板 → 条件写回 → 所有作品跟着筛」这条链在预览里开箱就能验到。
let previewFilterViewNextId = 1;
let previewFilterViews = [
  { id: 1, name: "未读长篇", payload: JSON.stringify({ readFilter: ["unread"], ratingFilter: [], wordsFilter: ["gte8w"], collectionFilter: 0, allWorksQuery: "", searchField: "title", status: "all", allWorksFavoritesOnly: false, imagesFilter: "all", sort: "date_desc" }), createdAt: "2026-09-15T10:00:00+00:00" },
  // 这条**故意留着 v1.2.40 之前的老格式**（单值字符串，不是数组）—— 喂无头验证的兼容场景：
  // 老模板读进来必须照样能用，不能因为筛选改成了多选就静默失效。
  { id: 2, name: "（老格式）未读", payload: JSON.stringify({ readFilter: "unread", ratingFilter: "all", wordsFilter: "all", collectionFilter: 0, allWorksQuery: "", searchField: "title", status: "all", allWorksFavoritesOnly: false, imagesFilter: "all", sort: "date_desc" }), createdAt: "2026-09-15T10:00:00+00:00" },
];
// 作者卡上的「上次同步」也要有值（真数据由 SQL 聚合，mock 里按相对日期造，标签才稳定）
previewAuthors[0].pixivLastSyncAt = previewDayAt(0, 8, 40);
previewAuthors[2].pixivLastSyncAt = previewDayAt(-2, 19, 10);
// 作品详情弹窗的个人字段（v1.2.0）：简介 / 阅读状态（0未读 1在读 2已读）/ 评分 / 笔记
previewWorks.forEach((work, index) => {
  work.synopsis = [
    // 1 号故意写成 Pixiv 那种 HTML 形态（`<br />` / `<strong>` / `<a href>` / `&amp;`）：
    // 抓回来的简介都长这样，界面必须净化后显示、外链要能点，就靠这条守
    "<br />本篇是布洛妮娅与希儿的日常向短篇，时间线接在主线之后，当作独立的甜品读也完全没问题。<br /><br />正文一共四章，配了 4 张插画，阅读版会把图一并打包进 EPUB。每一章都以一段没说完的对话收尾，作者说这是故意留的口子，让读者自己把后半句补上。<br /><br /><strong>四章里我最喜欢第三章：</strong>两个人在便利店门口站了很久，谁都没先开口，最后是雨先停了。那种「什么都没发生，但什么都变了」的感觉写得很稳。<br /><br />English/日本語版/한국어판：<a href=\"/jump.php?https%3A%2F%2Fallmylinks.com%2Fyunibobo\" target=\"_blank\">https://allmylinks.com/yunibobo</a><br />※ 完整版已在自己的平台放出 &amp; 感谢支持，转载前请先联系作者：<a href=\"https://example.com/contact\">点这里</a>",
    // 2 / 3 号留空，专门给「补抓简介」用：2 号当「作者没写简介」，3 号当「能补到」
    "",
    "",
    // 4 号没有 pixiv_novel_id（不是从 Pixiv 同步来的）→ 简介空、也从没问过 Pixiv，
    // 详情页该说「还没有简介」而不是「作者没写简介」，正好和 2 号形成两态对照
    "",
  ][index];
  work.readState = [2, 0, 1, 0][index];
  work.rating = [5, 0, 4, 0][index];
  work.note = ["重读第三遍了，插画加分。", "", "后半段有点赶，但氛围很好。", ""][index];
});
previewAuthors.forEach((author, index) => {
  author.newCount = [3, 0, 1][index];
  author.pixivLastSyncAt = ["2026-09-14T12:30:00+00:00", "", "2026-08-02T09:05:00+00:00"][index];
});

previewWorks.forEach((work, index) => {
  // 序号故意跳一号（1、3，缺 2）——「系列缺篇检测」在预览里也得验得到，
  // 全连着就永远显示「没有缺口」，那条路等于没验
  work.seriesOrder = index === 0 ? 1 : index === 1 ? 3 : 0;
  work.isNew = index === 0;
  // 作者归属（「所有作品」卡片要显示作者名、点作者名跳作品库 / 待补完整版按作者归堆）：
  // 前 3 篇归第 1 位作者，第 4 篇归第 2 位 —— 真数据由 SQL JOIN 出来
  work.authorName = index < 3 ? "雾海档案" : "Mori";
  work.authorId = index < 3 ? 1 : 2;
});

// 浏览器预览用的角色数据（真机数据在 Rust 侧的 characters 表里）
let previewCharacterGames = ["原神", "崩坏星穹铁道", "碧蓝航线"];
let previewCharacterNextId = 900;
let previewCharacters = [
  { id: 1, game: "原神", name: "甘雨", aliases: "Ganyu", heat: 19, source: "builtin", enabled: true },
  { id: 2, game: "原神", name: "雷电将军", aliases: "影", heat: 16, source: "builtin", enabled: true },
  { id: 3, game: "原神", name: "胡桃", aliases: "", heat: 14, source: "builtin", enabled: false },
  { id: 4, game: "崩坏星穹铁道", name: "希儿", aliases: "Seele", heat: 22, source: "builtin", enabled: true },
  { id: 5, game: "崩坏星穹铁道", name: "布洛妮娅", aliases: "Bronya", heat: 18, source: "builtin", enabled: true },
  { id: 6, game: "碧蓝航线", name: "绫波", aliases: "綾波|Ayanami", heat: 12, source: "builtin", enabled: true },
];

/**
 * 无头校验用：直接调「浏览器预览的假后端」。
 *
 * `invoke` 一旦发现 `window.__TAURI_INTERNALS__` 就走真 Tauri；而 `listen()` 没有它就必爆。
 * 于是校验脚本注入一个**只接管事件插件**的 `__TAURI_INTERNALS__`，其余命令转回这里 ——
 * 假后端始终只有一份实现。分支判断是同步的，临时摘掉标志是安全的。
 */
window.__mockInvoke = (command, args) => {
  const saved = window.__TAURI_INTERNALS__;
  window.__TAURI_INTERNALS__ = undefined;
  try { return invoke(command, args); } finally { window.__TAURI_INTERNALS__ = saved; }
};

async function invoke(command, args = {}) {
  if (window.__TAURI_INTERNALS__) return tauriInvoke(command, args);
  // 无头浏览器验证用：最后一份入参 + 完整调用流水（判断"有没有真的打开文件"要看流水）
  window.__lastInvoke = { command, args };
  window.__invokeLog = (window.__invokeLog || []).concat([{ command, args }]);
  if (command === "list_authors") return previewAuthors;
  if (command === "list_works") {
    return previewWorkPool().filter((work) => (!args.query || mockSearchText(work, args.searchField).includes(args.query)) && (args.status === "all" || (args.status === "purchased") === Boolean(work.purchasedPath)) && (!args.favoritesOnly || work.favorite) && mockFilterPass(work, args.collectionId, args.imagesFilter));
  }
  if (command === "list_all_works") {
    const rows = previewWorkPool().filter((work) => (!args.query || mockSearchText(work, args.searchField).includes(args.query)) && (args.status === "all" || (args.status === "purchased") === Boolean(work.purchasedPath)) && (!args.favoritesOnly || work.favorite) && mockFilterPass(work, args.collectionId, args.imagesFilter));
    if (args.sort === "added_desc") rows.sort((left, right) => right.id - left.id);
    return rows;
  }
  if (command === "list_series_works") return previewWorkPool().filter((work) => work.seriesId === args.seriesId);
  if (command === "search_full_text") {
    // 预览里没有真的本地正文文件可扫，拿 synopsis 当「正文」占位 ——
    // 命中的篇目、片段截取、计数、截断标记这些**前端要处理的东西**都能照验。
    const needle = String(args.query || "").trim();
    // v1.3.33：和后端同一口径 —— 按空白切词、取交集（每个词都得出现）、不区分大小写
    // v1.3.35：词表也去重（顺序保留首次出现），这样每篇的 termCounts 能和它一一对齐
    const terms = [];
    for (const piece of needle.split(/\s+/)) {
      if (piece && !terms.includes(piece)) terms.push(piece);
    }
    // v1.3.39：同义词 —— 开关开着时，每个词先找到它所属的组，整组所有写法都算这个词的命中；
    // 同组两个输入词只算一次（用先出现的那个词显示），和后端同一套口径。
    const synonymState = window.__previewSynonyms || { enabled: false, groups: [] };
    const termGroups = [];
    for (const term of terms) {
      const key = term.toLowerCase();
      const group = synonymState.enabled
        ? (synonymState.groups || []).find((items) => items.some((item) => String(item).toLowerCase() === key))
        : null;
      if (group && termGroups.some((entry) => entry.group === group)) continue;
      termGroups.push({ display: term, variants: group ? group.map(String) : [term], group: group || null });
    }
    const matched = [];
    let scannedCount = 0;
    if (termGroups.length) {
      for (const work of previewWorkPool()) {
        const text = String(work.synopsis || "");
        if (!text) continue;
        scannedCount += 1;
        const lowered = text.toLowerCase();
        const snippets = [];
        let hitCount = 0;
        // 每个词各自出现几次（v1.3.35：卡片底部要分开报），片段轮流取（一篇最多 3 段）
        const termCounts = [];
        const queues = [];
        let missed = false;
        for (const entry of termGroups) {
          // 每个写法各自找位置，再按起点排序去重叠：同一处被两个同义词命中只算一次
          const starts = [];
          for (const variant of entry.variants) {
            const word = variant.toLowerCase();
            let from = 0;
            for (;;) {
              const at = lowered.indexOf(word, from);
              if (at < 0) break;
              starts.push({ at, length: variant.length });
              from = at + word.length;
            }
          }
          starts.sort((left, right) => left.at - right.at || right.length - left.length);
          const unique = [];
          let lastEnd = -1;
          for (const item of starts) {
            if (item.at < lastEnd) continue;
            lastEnd = item.at + item.length;
            unique.push(item);
          }
          if (!unique.length) { missed = true; break; }
          hitCount += unique.length;
          termCounts.push(unique.length);
          queues.push(unique);
        }
        if (missed) continue;
        for (let depth = 0; snippets.length < 3; depth += 1) {
          let taken = false;
          for (const queue of queues) {
            if (snippets.length >= 3) break;
            const item = queue[depth];
            if (!item) continue;
            taken = true;
            const at = item.at;
            const length = item.length;
            snippets.push({
              before: text.slice(Math.max(0, at - 36), at).replace(/\s+/g, " ").trim(),
              hit: text.slice(at, at + length),
              after: text.slice(at + length, at + length + 36).replace(/\s+/g, " ").trim(),
            });
          }
          if (!taken) break;
        }
        if (hitCount) matched.push({ workId: work.id, hitCount, termCounts, snippets });
      }
    }
    matched.sort((left, right) => right.hitCount - left.hitCount || left.workId - right.workId);
    // v1.3.34：真后端不再按 200 截断，这里也得跟着放开 —— 否则预览里永远只看到 200 篇，
    // 分批渲染根本验不出来。传正数 limit 才截断。
    const limit = Number(args.limit) > 0 ? Number(args.limit) : 0;
    return {
      hits: limit ? matched.slice(0, limit) : matched,
      scannedCount,
      missing: [],
      missingCount: 0,
      elapsedMs: 8,
      truncated: Boolean(limit) && matched.length > limit,
    };
  }
  // 作品分享包（v1.3.18）：预览里没有真文件系统，回一份形状正确的假回执 ——
  // 前端要处理的「进度浮层 → toast → 打开目录」这条链照样验得到。
  if (command === "export_works_package") {
    const pickedWorks = (args.workIds || []).length;
    const pickedAuthors = (args.authorIds || []).length;
    return { path: `D:\\预览\\作品分享包-${pickedWorks + pickedAuthors}.zip`, works: pickedWorks || pickedAuthors * 3, authors: pickedAuthors, skipped: 0 };
  }
  if (command === "import_data") {
    const given = String(args.path || "");
    const isLibrary = /\.db$/i.test(given);
    return { kind: isLibrary ? "library" : "package", authorsCreated: 1, worksAdded: 2, worksUpgraded: 1, worksSkipped: 1, path: given, restartedNeeded: isLibrary };
  }
  // 导入分享包先看清单再挑作者（v1.3.59）：预览里给一份两作者 + 一行散篇，够验面板与计数
  if (command === "inspect_works_package") {
    const given = String(args.path || "");
    return {
      root: `D:\\预览\\import-tmp-${given.replace(/[\\/]/g, "-")}`,
      source: given,
      ephemeral: true,
      version: 2,
      exportedAt: "2026-11-07 01:00:00",
      works: 6,
      authors: [
        { name: "预览作者甲", works: 3, stray: false },
        { name: "预览作者乙", works: 2, stray: false },
        { name: "散篇", works: 1, stray: true },
      ],
    };
  }
  if (command === "import_works_package_selected") {
    const picked = (args.authors || []).length;
    return { kind: "package", authorsCreated: picked, worksAdded: picked * 2, worksUpgraded: 0, worksSkipped: 0, path: String(args.root || ""), restartedNeeded: false };
  }
  // 作者融合（v1.3.61）：预览里给一点假数据，好让按钮点下去有反应
  if (command === "author_accounts") {
    const author = previewAuthors.find((item) => item.id === Number(args.authorId));
    if (!author) return [];
    const accounts = [{ id: author.id, name: author.name, homepage: author.homepage || "", lastSyncAt: author.pixivLastSyncAt || "", missingSince: "", workCount: author.workCount || 0 }];
    if (Number(author.accounts) > 0) {
      accounts.push({ id: author.id + 900, name: `${author.name}（小号）`, homepage: "https://www.pixiv.net/users/900001", lastSyncAt: "", missingSince: "2026-11-01", workCount: 0 });
    }
    return accounts;
  }
  if (command === "merge_authors") {
    const ids = args.memberIds || [];
    return { authorId: 999, accounts: ids.length, worksMoved: ids.length * 3, hiddenDuplicates: Math.max(0, ids.length - 1) };
  }
  if (command === "unmerge_author") return null;
  if (command === "scan_author_duplicates") {
    return {
      threshold: 70,
      exact: [{ kind: "exact", title: "预览重复篇（同名）", items: [
        { workId: 1, title: "预览重复篇（同名）", releaseDate: "2026-10-01", hasFull: true, imageCount: 4, wordCount: 12000, originAuthorId: 1, originAuthorName: "预览作者甲", hidden: false },
        { workId: 2, title: "预览重复篇（同名）", releaseDate: "2026-09-01", hasFull: false, imageCount: 0, wordCount: 9000, originAuthorId: 2, originAuthorName: "预览作者甲（小号）", hidden: true },
      ] }],
      similar: [],
    };
  }
  if (command === "resolve_duplicate_pick") return (args.workIds || []).length;
  // 系列序号故意留一个空号（1、3，缺 2），好让「缺篇检测」在预览里也验得到。
  // v1.2.96：系列改成**内存可变**（新建 / 重命名 / 删除要能在预览里看得出效果）
  if (command === "list_series") return previewSeries.map((item) => ({ ...item }));
  if (command === "create_series") {
    const record = { id: `local-${Date.now()}-${previewSeries.length}`, title: String(args.title || "").trim(), workCount: 0, purchasedCount: 0, previewCount: 0, coverPath: "", maxOrder: 0, readCount: 0, gapOrders: [] };
    if (!record.title) throw new Error("系列名不能为空");
    if (previewSeries.some((item) => item.title === record.title)) throw new Error(`已经有一个叫「${record.title}」的系列了`);
    previewSeries.push(record);
    return { ...record };
  }
  if (command === "rename_series") {
    const series = previewSeries.find((item) => item.id === args.seriesId);
    if (!series) throw new Error("这个系列不存在");
    const title = String(args.title || "").trim();
    if (!title) throw new Error("系列名不能为空");
    if (previewSeries.some((item) => item.id !== series.id && item.title === title)) throw new Error(`已经有一个叫「${title}」的系列了`);
    series.title = title;
    for (const work of previewWorks) if (work.seriesId === series.id) work.seriesTitle = title;
    return undefined;
  }
  if (command === "delete_series") {
    const index = previewSeries.findIndex((item) => item.id === args.seriesId);
    if (index < 0) throw new Error("这个系列不存在");
    // 只解绑，不删作品（和后端一个语义）
    let unbound = 0;
    for (const work of previewWorks) {
      if (work.seriesId === args.seriesId) { work.seriesId = ""; work.seriesTitle = ""; work.seriesOrder = 0; unbound += 1; }
    }
    previewSeries.splice(index, 1);
    return unbound;
  }
  // 待补完整版工作台（v1.2.7）：mock 里「没有完整版」就等于 purchasedPath 为空。
  // authorName 按 authorId 现查，别统一写成第 1 位作者 —— 工作台第一层是按作者归堆的，
  // 名字全一样就看不出分组对不对了（真数据由 SQL JOIN 出来）
  if (command === "list_missing_full") return previewWorkPool().filter((work) => !work.purchasedPath).map((work) => ({ ...work, authorName: previewAuthors.find((author) => author.id === work.authorId)?.name || "未知作者" }));
  if (command === "set_works_need_full_state") {
    // 和真后端一样记下处理时间（0 = 恢复未处理，把时间清掉）。
    // 找的是 **pool** 而不是 previewWorks：开了数据倍率之后 id 是复制出来的，
    // 只认原始那 4 条的话，批量标记会「调了命令但一篇都没变」。
    args.workIds.forEach((id) => {
      const work = previewWorkPool().find((item) => item.id === id);
      if (!work) return;
      work.needFullState = args.state;
      work.needFullMarkedAt = args.state === 0 ? "" : new Date().toISOString();
    });
    return args.workIds.length;
  }
  // 批量补充（v1.2.7）
  if (command === "remove_works_from_collections") {
    let removed = 0;
    args.workIds.forEach((id) => {
      const work = previewWorks.find((item) => item.id === id);
      if (!work) return;
      const before = (work.collectionIds || []).length;
      work.collectionIds = (work.collectionIds || []).filter((collectionId) => !args.collectionIds.includes(collectionId));
      removed += before - work.collectionIds.length;
      work.favorite = work.collectionIds.length > 0;
    });
    return removed;
  }
  if (command === "set_works_rating") {
    args.workIds.forEach((id) => {
      const work = previewWorks.find((item) => item.id === id);
      if (work) work.rating = args.rating;
      if (args.rating > 0) dropPreviewWatchLater(id);
    });
    return args.workIds.length;
  }
  // 自动备份（v1.2.7）：浏览器预览里不落盘，只回一份假的记录
  if (command === "list_backups") return [
    { path: "D:\\备份\\library-auto-20260916-120000000.db", name: "library-auto-20260916-120000000.db", size: 1_835_008, createdAt: "2026-09-16 12:00" },
    { path: "D:\\备份\\library-auto-20260915-090000000.db", name: "library-auto-20260915-090000000.db", size: 1_792_000, createdAt: "2026-09-15 09:00" },
  ];
  if (command === "backup_database_now") return { path: "D:\\备份\\library-auto-20260916-235900000.db", name: "library-auto-20260916-235900000.db", size: 1_835_008, createdAt: "2026-09-16 23:59" };
  if (command === "auto_backup_if_due") return null;
  // 字数后台补算（v1.2.8）：浏览器预览里字数都是现成的，没什么可补的。
  // v1.2.21 起「同步完就地补字数」要能验：脚本用 `window.__wordCountProgress`
  // 预置一串返回（数组按次取，用完停在最后一个），不预置就还是老样子。
  if (command === "refresh_word_counts") {
    const scripted = window.__wordCountProgress;
    if (Array.isArray(scripted) && scripted.length) {
      const step = scripted[Math.min(window.__wordCountStep || 0, scripted.length - 1)];
      window.__wordCountStep = (window.__wordCountStep || 0) + 1;
      return step;
    }
    // 「补算完再刷列表」要真能看见字数变化：脚本用 `__wordCountApply` 预置
    // 「这次把哪几篇算成多少字」，应用一次即清空（真机是落库，这里落预览对象）
    const pending = window.__wordCountApply;
    if (Array.isArray(pending) && pending.length) {
      pending.forEach((item) => {
        const work = previewWorks.find((entry) => entry.id === item.id) || previewWorkPool().find((entry) => entry.id === item.id);
        if (work) work.wordCount = item.wordCount;
      });
      window.__wordCountApply = null;
      return { updated: pending.length, remaining: 0 };
    }
    return { updated: 0, remaining: 0 };
  }
  if (command === "set_work_series") { const work = previewWorks.find((item) => item.id === args.workId); if (work) { work.seriesId = args.seriesId; work.seriesTitle = "雾海档案短篇系列"; work.seriesOrder = args.seriesOrder; } return; }
  // 「字数重算」（v1.3.68）：设置 → 批量维护的那个按钮。脚本要看提示可预置
  // `window.__recountWordCounts` 拿指定返回值，否则回一份「全算成功」的假数据。
  if (command === "recount_all_word_counts") {
    if (window.__recountWordCounts) return window.__recountWordCounts;
    return { total: previewWorks.length, updated: previewWorks.length, missing: 0, elapsedMs: 1200 };
  }
  if (command === "backfill_work_covers") return { fixedCount: 0, failedCount: 0, skippedCount: 0, failedTitles: [] };
  // 收藏夹：真数据在 collection_works 关联表里，mock 里挂在作品对象上（collectionIds）
  // 筛选模板（v1.2.9）：真数据在 filter_views 表里，这里存内存就够预览用
  if (command === "list_filter_views") return previewFilterViews.map((view) => ({ ...view }));
  if (command === "save_filter_view") {
    const record = { id: ++previewFilterViewNextId, name: args.name, payload: args.payload, createdAt: new Date().toISOString() };
    previewFilterViews.push(record);
    return { ...record };
  }
  if (command === "rename_filter_view") {
    const view = previewFilterViews.find((item) => item.id === args.id);
    if (!view) throw new Error("没找到这个筛选模板");
    view.name = args.name;
    return { ...view };
  }
  if (command === "update_filter_view") {
    const view = previewFilterViews.find((item) => item.id === args.id);
    if (!view) throw new Error("没找到这个筛选模板");
    view.payload = args.payload;
    return { ...view };
  }
  if (command === "delete_filter_view") {
    const index = previewFilterViews.findIndex((item) => item.id === args.id);
    if (index >= 0) previewFilterViews.splice(index, 1);
    return;
  }
  // 合集 EPUB：预览里不真写文件，报个账就完事（真机走 Rust 那套本地正文打包）
  if (command === "export_anthology_epub") {
    const works = args.workIds.map((id) => previewWorks.find((work) => work.id === id)).filter(Boolean);
    const skipped = works.filter((work) => !work.previewPath && !work.purchasedPath).map((work) => work.title);
    return { title: args.title, outputPath: args.path, chapters: works.length - skipped.length, imageCount: 0, sizeBytes: 1024 * 512 * (works.length - skipped.length), skipped };
  }
  // 合集阅读（v1.3.68）：预览里不真合成也不真打开，只记一笔好让无头校验看得出来点到了
  if (command === "open_anthology_epub") {
    const works = (args.workIds || []).map((id) => previewWorks.find((work) => work.id === id)).filter(Boolean);
    const skipped = works.filter((work) => !work.previewPath && !work.purchasedPath).map((work) => work.title);
    window.__previewAnthologyOpened = { title: args.title, workIds: args.workIds || [], chapters: works.length - skipped.length };
    // 真机落在「<作者目录>/合集/」下，预览照这个形状写，方便无头断言路径口径
    const owner = works[0]?.authorName || "data";
    return {
      title: args.title,
      outputPath: `C:/Users/preview/${owner}/合集/${args.title}.epub`,
      chapters: works.length - skipped.length,
      imageCount: 0,
      sizeBytes: 1024 * 512 * Math.max(1, works.length - skipped.length),
      skipped,
      cached: false,
    };
  }
  if (command === "list_collections") return previewCollections.map((collection) => {
    const members = previewWorks.filter((work) => (work.collectionIds || []).includes(collection.id));
    return { id: collection.id, name: collection.name, createdAt: collection.createdAt, workCount: members.length, coverPath: members[0]?.coverPath || "" };
  });
  // ---- 作者收藏夹（v1.2.33）：和作品收藏夹相互独立的一套 ----
  // v1.2.44 的两个「默认收藏夹」命令：预览里就地找 / 建一个叫「我的收藏」的夹
  if (command === "ensure_default_collection") {
    let target = previewCollections.find((item) => item.name === "我的收藏");
    if (!target) {
      target = { id: Math.max(0, ...previewCollections.map((item) => item.id)) + 1, name: "我的收藏", createdAt: new Date().toISOString() };
      previewCollections.push(target);
    }
    return target.id;
  }
  if (command === "ensure_default_author_collection") {
    let target = previewAuthorCollections.find((item) => item.name === "我的收藏");
    if (!target) {
      target = { id: Math.max(0, ...previewAuthorCollections.map((item) => item.id)) + 1, name: "我的收藏", createdAt: new Date().toISOString() };
      previewAuthorCollections.push(target);
    }
    return target.id;
  }
  if (command === "list_author_collections") return previewAuthorCollections.map((collection) => {
    const members = previewAuthors.filter((author) => (author.authorCollectionIds || []).includes(collection.id));
    return { id: collection.id, name: collection.name, createdAt: collection.createdAt, authorCount: members.length, coverPath: members[0]?.avatarPath || "" };
  });
  if (command === "create_author_collection") {
    const id = previewAuthorCollections.reduce((max, item) => Math.max(max, item.id), 0) + 1;
    const createdAt = new Date().toISOString();
    previewAuthorCollections.push({ id, name: args.name, createdAt });
    return { id, name: args.name, authorCount: 0, coverPath: "", createdAt };
  }
  if (command === "rename_author_collection") { const target = previewAuthorCollections.find((item) => item.id === args.id); if (target) target.name = args.name; return { id: args.id, name: args.name, authorCount: 0, coverPath: "", createdAt: "" }; }
  if (command === "delete_author_collection") {
    const index = previewAuthorCollections.findIndex((item) => item.id === args.id);
    if (index >= 0) previewAuthorCollections.splice(index, 1);
    previewAuthors.forEach((author) => { author.authorCollectionIds = (author.authorCollectionIds || []).filter((id) => id !== args.id); author.starred = author.authorCollectionIds.length > 0; });
    return;
  }
  if (command === "author_collections_of") return previewAuthors.find((author) => author.id === args.authorId)?.authorCollectionIds || [];
  if (command === "set_author_collections") {
    const author = previewAuthors.find((item) => item.id === args.authorId);
    if (author) { author.authorCollectionIds = [...args.collectionIds]; author.starred = author.authorCollectionIds.length > 0; }
    return;
  }
  if (command === "remove_authors_from_author_collections") {
    (args.authorIds || []).forEach((authorId) => {
      const author = previewAuthors.find((item) => item.id === authorId);
      if (author) { author.authorCollectionIds = (author.authorCollectionIds || []).filter((id) => !(args.collectionIds || []).includes(id)); author.starred = author.authorCollectionIds.length > 0; }
    });
    return (args.authorIds || []).length;
  }
  if (command === "list_author_collection_authors") return previewAuthors.filter((author) => (author.authorCollectionIds || []).includes(args.collectionId));
  if (command === "create_collection") {
    const id = previewCollections.reduce((max, item) => Math.max(max, item.id), 0) + 1;
    const createdAt = new Date().toISOString();
    previewCollections.push({ id, name: args.name, createdAt });
    return { id, name: args.name, workCount: 0, coverPath: "", createdAt };
  }
  if (command === "rename_collection") { const target = previewCollections.find((item) => item.id === args.id); if (target) target.name = args.name; return { id: args.id, name: args.name, workCount: 0, coverPath: "", createdAt: "" }; }
  if (command === "delete_collection") {
    const index = previewCollections.findIndex((item) => item.id === args.id);
    if (index >= 0) previewCollections.splice(index, 1);
    previewWorks.forEach((work) => { work.collectionIds = (work.collectionIds || []).filter((id) => id !== args.id); work.favorite = work.collectionIds.length > 0; });
    return;
  }
  if (command === "work_collections") return previewWorks.find((work) => work.id === args.workId)?.collectionIds || [];
  // 浏览器预览里的假「阅读版」文件：第一篇故意给个和正文不同的路径，好看清详情页那一行
  if (command === "work_reading_path") return args.workId === 1 ? "D:\\已购\\希儿.html" : "";
  if (command === "set_work_collections") {
    const work = previewWorks.find((item) => item.id === args.workId);
    if (work) { work.collectionIds = [...args.collectionIds]; work.favorite = work.collectionIds.length > 0; }
    return;
  }
  if (command === "list_collection_works") return previewWorks.filter((work) => (work.collectionIds || []).includes(args.collectionId) && mockFilterPass(work, args.alsoInCollectionId, args.imagesFilter) && (!args.query || mockSearchText(work, args.searchField).includes(args.query)));
  // 浏览历史：mock 里存 workId，出口时再挂上作品对象（真机是一条 SQL JOIN 出来）
  if (command === "list_history") return previewHistory.map((entry) => ({ ...entry, work: previewWorks.find((work) => work.id === entry.workId) })).filter((entry) => entry.work && (!args.query || entry.work.title.includes(args.query)));
  if (command === "clear_history") { previewHistory.length = 0; return; }
  if (command === "remove_history") { const index = previewHistory.findIndex((entry) => entry.workId === args.workId); if (index >= 0) previewHistory.splice(index, 1); return; }
  // 稍后再看：同浏览历史一套写法，只是没有「看过几次」，只有「什么时候加进来的」
  if (command === "list_watch_later") return previewWatchLater.map((entry) => ({ ...entry, work: previewWorks.find((work) => work.id === entry.workId) })).filter((entry) => entry.work && (!args.query || entry.work.title.includes(args.query)));
  if (command === "list_watch_later_ids") return previewWatchLater.map((entry) => entry.workId);
  if (command === "add_watch_later") {
    const found = previewWatchLater.find((entry) => entry.workId === args.workId);
    if (found) found.addedAt = new Date().toISOString();
    else previewWatchLater.unshift({ workId: args.workId, addedAt: new Date().toISOString() });
    return;
  }
  if (command === "remove_watch_later") { const index = previewWatchLater.findIndex((entry) => entry.workId === args.workId); if (index >= 0) previewWatchLater.splice(index, 1); return; }
  if (command === "clear_watch_later") { previewWatchLater.length = 0; return; }
  if (command === "toggle_has_images") { const work = previewWorks.find((item) => item.id === args.workId); if (work) work.hasImages = !work.hasImages; return; }
  // 切换完整版 / 预览版（详情里的「设为预览版 / 设为完整版」按钮）。预览里没有真文件系统，
  // 就只把 purchasedPath 置空 / 补一个假路径 —— 卡片和详情的版本字样全看这个字段。
  if (command === "mark_work_as_preview") { const work = previewWorks.find((item) => item.id === args.workId); if (work) work.purchasedPath = ""; return; }
  if (command === "mark_work_as_full") { const work = previewWorks.find((item) => item.id === args.workId); if (work && !work.purchasedPath) work.purchasedPath = `D:\\已购\\${work.title}.txt`; return; }
  // 作品个人元数据（v1.2.0）：评分 / 阅读状态 / 笔记
  if (command === "set_work_meta") {
    const work = previewWorks.find((item) => item.id === args.workId);
    if (work) {
      if (args.readState !== null && args.readState !== undefined) work.readState = args.readState;
      if (args.rating !== null && args.rating !== undefined) work.rating = args.rating;
      if (args.note !== null && args.note !== undefined) work.note = String(args.note).trim();
    }
    if (args.readState === 2 || (args.rating !== null && args.rating !== undefined && args.rating > 0)) {
      dropPreviewWatchLater(args.workId);
    }
    return;
  }
  if (command === "set_works_read_state") {
    let changed = 0;
    for (const workId of args.workIds || []) {
      const work = previewWorks.find((item) => item.id === workId);
      if (work) { work.readState = args.readState; changed += 1; }
      if (args.readState === 2) dropPreviewWatchLater(workId);
    }
    return changed;
  }
  if (command === "add_works_to_collections") {
    // 并集插入：不会把作品从别的收藏夹里踢出去
    for (const workId of args.workIds || []) {
      const work = previewWorks.find((item) => item.id === workId);
      if (!work) continue;
      const current = new Set(work.collectionIds || []);
      for (const collectionId of args.collectionIds || []) current.add(collectionId);
      work.collectionIds = [...current];
      work.favorite = work.collectionIds.length > 0;
    }
    return (args.workIds || []).length;
  }
  if (command === "update_works_tags") {
    const split = (raw) => String(raw || "").split("|").map((tag) => tag.trim()).filter(Boolean);
    const add = split(args.add);
    const remove = split(args.remove);
    let changed = 0;
    for (const workId of args.workIds || []) {
      const work = previewWorks.find((item) => item.id === workId);
      if (!work) continue;
      const before = split(work.tags);
      const tags = before.slice();
      for (const tag of add) if (!tags.some((existing) => existing.toLowerCase() === tag.toLowerCase())) tags.push(tag);
      const kept = tags.filter((tag) => !remove.some((tag2) => tag2.toLowerCase() === tag.toLowerCase()));
      if (kept.join("|") !== before.join("|")) { work.tags = kept.join("| "); changed += 1; }
    }
    return changed;
  }
  if (command === "synopsis_backfill_status") {
    const empty = previewWorks.filter((work) => work.pixivNovelId && !work.synopsis);
    const checked = empty.filter((work) => mockNoSynopsis.has(work.id)).length;
    return { pending: empty.length - checked, checkedNoSynopsis: checked };
  }
  if (command === "backfill_synopses") {
    const empty = previewWorks.filter((work) => work.pixivNovelId && !work.synopsis);
    const targets = args.recheck ? empty : empty.filter((work) => !mockNoSynopsis.has(work.id));
    let updated = 0;
    let noSynopsis = 0;
    targets.forEach((work) => {
      // 偶数 id 当「作者根本没写简介」：补抓永远补不出来，只能记下来别重复问。
      // 同时打上 synopsisChecked（对齐后端 works.synopsis_checked=1），
      // 详情页靠它把「作者没写」和「还没补抓」分开说。
      if (work.id % 2 === 0) { mockNoSynopsis.add(work.id); work.synopsisChecked = true; noSynopsis += 1; return; }
      work.synopsis = "（补抓到的简介示例）";
      updated += 1;
    });
    return { total: targets.length, updated, noSynopsis, failed: 0, cancelled: false, throttled: false };
  }
  if (command === "scan_work_files") {
    // mock 里只造「完整版目录下有一篇的文件被人挪走了」这一条失效
    const missing = previewWorks.filter((work) => work.purchasedPath && work.id === 3).map((work) => ({ workId: work.id, title: work.title, kind: "purchased", path: work.purchasedPath }));
    return { checked: previewWorks.filter((work) => work.purchasedPath || work.previewPath).length, missing, totalBytes: 187000000, totalFiles: 41, authors: [{ authorId: 1, authorName: "雾海档案", bytes: 121000000, fileCount: 22 }, { authorId: 2, authorName: "Mori", bytes: 66000000, fileCount: 19 }] };
  }
  if (command === "clear_missing_bindings") {
    const targets = previewWorks.filter((work) => work.purchasedPath && work.id === 3);
    targets.forEach((work) => { work.purchasedPath = ""; });
    return targets.length;
  }
  if (command === "export_work_list") {
    const count = args.scope === "collection" ? previewWorks.filter((work) => (work.collectionIds || []).includes(args.scopeId)).length : args.scope === "ids" ? (args.workIds || []).length : previewWorks.length;
    return { written: count, path: args.path };
  }
  if (command === "delete_work") { const index = previewWorks.findIndex((item) => item.id === args.workId); if (index >= 0) previewWorks.splice(index, 1); return; }
  if (command === "delete_works") { for (const workId of args.workIds) { const index = previewWorks.findIndex((item) => item.id === workId); if (index >= 0) previewWorks.splice(index, 1); } return; }
  // v1.3.2：彻底删除 —— 浏览器预览里没有真文件系统，只把记录摘掉、报个数
  if (command === "delete_work_with_files") { const index = previewWorks.findIndex((item) => item.id === args.workId); if (index >= 0) previewWorks.splice(index, 1); return { recycled: 2, skippedShared: 0, failed: 0 }; }
  if (command === "set_author_order") {
    const byId = new Map(previewAuthors.map((author) => [author.id, author]));
    const ordered = args.authorIds.map((id) => byId.get(id)).filter(Boolean);
    if (ordered.length === previewAuthors.length) previewAuthors.splice(0, previewAuthors.length, ...ordered);
    return;
  }
  // 搜索网站给了两条示例，方便在浏览器里直接看设置面板和右键菜单长什么样
  if (command === "get_app_settings") return { pixivCookie: "", excludedTags: "", defaultPreviewDir: "", defaultPurchasedDir: "", autoGroupDir: "", autoCreateDirs: false, syncWorksOnNewAuthor: false, syncWorksOnStrayPromote: false, minimumTextCount: 0, pixivDelayThreshold: 150, pixivDelaySeconds: 1, similarityThreshold: 70, minSimilarityThreshold: 30, matchTitleLength: 0, imageQuality: "1200", syncImageFormat: "epub", epubImageQuality: "1200", autoCheckUpdate: true, recordHistory: true, fullVersionKeywords: ["全文放出"], previewVersionKeywords: ["购买", "全文", "fanbox.cc", "booth.pm", "fansky.co", "fansky.net", "aifans.fans", "allmylinks.com", "fantia.jp", "ci-en.net", "patreon.com", "afdian.net", "ifdian.net", "ko-fi.com", "buymeacoffee.com", "dlsite.com", "melonbooks.co.jp", "gumroad.com", "hmiko.com", "ifanso.com", "azz.net", "linktr.ee", "lit.link"], autoBackupEnabled: true, autoBackupKeep: 7, updateMirrors: ["https://ghproxy.net/", "https://gh-proxy.com/", "https://ghfast.top/", "https://gh.xxooo.cf/"], searchSites: [{ name: "尚香书苑", url: "https://sxsy45.com/search.php?mod=forum&orderby=dateline&ascdesc=desc&searchsubmit=yes&srchtxt=" }], ...(window.__mockAppSettings || {}) };
  if (command === "save_app_settings") return args.settings;
  // EPUB 插图压缩（v1.3.44）：预览里没有真 EPUB 文件，进度事件也不会来，
  // 给一个「一本都没扫到」的结果，只要界面不炸就算过。
  if (command === "compress_epub_images") return { scannedCount: 0, compressedCount: 0, skippedCount: 0, failedCount: 0, savedBytes: 0, cancelled: false };
  if (command === "cancel_epub_image_compress") return;
  // 同义词（v1.3.39）：预览里存在内存上，刷新页面就回到默认
  if (command === "get_synonyms") return window.__previewSynonyms || { enabled: false, groups: [] };
  if (command === "save_synonyms") {
    const settings = args.settings || { enabled: false, groups: [] };
    const groups = (settings.groups || []).map((group) => group.map(String)).filter((group) => group.length >= 2);
    window.__previewSynonyms = { enabled: Boolean(settings.enabled), groups };
    return window.__previewSynonyms;
  }
  // 浏览器预览默认当作「已是最新版」；要看更新界面就把 window.__mockUpdateCheck 塞进来
  // 预览环境没有 Tauri 后端：给个默认「没填过 Cookie」，验证脚本可以塞 window.__mockCookieProbe 覆盖
  if (command === "check_pixiv_cookie") return window.__mockCookieProbe || { ok: false, status: "missing", message: "预览环境里没有 Pixiv Cookie。", userName: null, checkedAtMs: Date.now() };
  if (command === "check_for_update") return window.__mockUpdateCheck || { currentVersion: APP_VERSION, latestVersion: APP_VERSION, hasUpdate: false, releaseUrl: "https://github.com/fromzero1501/pixiv-novel-downloader/releases", releaseMirrorUrl: "https://ghproxy.net/https://github.com/fromzero1501/pixiv-novel-downloader/releases", asset: null, source: "直连 GitHub" };
  if (command === "download_update") {
    window.__mockUpdateDownload = { version: args.version, assetName: args.assetName, urls: args.urls };
    // 真实后端落盘一律是固定的 `PixivNovelDownloader.exe.new`（v1.3.54 起）
    return "D:\\示例\\程序目录\\PixivNovelDownloader.exe.new";
  }
  if (command === "apply_update") { window.__mockUpdateApplied = args.path; return; }
  if (command === "create_desktop_shortcut") {
    const link = "C:\\Users\\预览用户\\Desktop\\收藏记录（Pixiv小说下载管理器）.lnk";
    window.__mockShortcut = link;
    return link;
  }
  // 更新说明：默认给一段像样的示例；要看「取不到」的样子就设 window.__mockReleaseNotesError
  if (command === "fetch_release_notes") {
    if (window.__mockReleaseNotesError) throw new Error(window.__mockReleaseNotesError);
    return window.__mockReleaseNotes || {
      version: args.version,
      title: `v${args.version} —— 自动更新 + 内置图文帮助`,
      notes: "软件自动更新（可配置加速镜像）\n- 版本识别走发布页跳转解析，不调用 GitHub API\n- 内置 4 条国内镜像，查版本与下载都自动回退\n\n帮助文档不再外置\n- 应用内帮助页用 Shadow DOM 装载，截图不再变形\n- 删除外置 help.html（文件取不到时不影响使用）",
      source: "直连 GitHub",
    };
  }
  if (command === "cleanup_old_portable_builds") return { removed: [], failed: [], layout: "fixed", exeName: "PixivNovelDownloader.exe", legacyExe: [] };
  if (command === "default_update_mirror_list") return ["https://ghproxy.net/", "https://gh.monlor.com/", "https://ghfile.geekertao.top/", "https://gh-proxy.net/"];
  if (command === "refresh_reading_image_counts") return { scannedCount: 0, updatedCount: 0 };
  if (command === "rescan_has_images") return { scannedCount: 0, markedCount: 0 };
  // 预览里"读文件"给一份像样的假 Cookie：真机读到的是一整行，回空串的话
  // 「导入 Cookie 文件」这条链在无头校验里验不出东西（框被清空，看着像没生效）
  if (command === "read_pixiv_cookie_file") return "PHPSESSID=12345678_preview_cookie;";
  // 浏览器预览里没有真窗口：开/关登录窗都当成功，回话靠无头脚本手动发 pixiv-login-state
  if (command === "open_pixiv_login") return;
  if (command === "close_pixiv_login") return;
  if (command === "sync_pixiv_author_profile") {
    // 无头脚本要验"同步失败且没填名字就拦住保存"：塞 window.__mockSyncProfileError 让它抛
    if (window.__mockSyncProfileError) throw new Error(String(window.__mockSyncProfileError));
    return { id: args.authorId ?? null, name: "Pixiv 作者", homepage: args.homepage, avatarPath: "", notes: "", previewDir: "", purchasedDir: "", matchThreshold: 70, pixivLastSyncAt: "", avatarManaged: false };
  }
  // v1.3.4：新增作者允许"只填主页"——预览里把保存真的收进 previewAuthors，列表才看得到新作者
  if (command === "save_author") {
    const input = args.author || {};
    const existing = previewAuthors.find((item) => input.id && item.id === Number(input.id));
    const id = existing ? existing.id : previewAuthors.reduce((max, item) => Math.max(max, item.id), 0) + 1;
    const record = { id, name: String(input.name || "").trim(), aliases: input.aliases || "", homepage: input.homepage || "", avatarPath: input.avatarPath || "", notes: input.notes || "", previewDir: input.previewDir || "", purchasedDir: input.purchasedDir || "", matchThreshold: 70, workCount: 0, purchasedCount: 0, imagesCount: 0, favoriteCount: 0, newCount: 0, starred: false };
    if (existing) Object.assign(existing, record); else previewAuthors.push(record);
    return { ...record };
  }
  if (command === "update_work_tags") { const work = previewWorks.find((item) => item.id === args.workId); if (work) work.tags = args.tags.join("|"); return; }
  if (command === "copy_previews_to_purchased") return { copiedCount: args.workIds.length, boundCount: args.workIds.length, skippedCount: 0 };
  // 真机打开的是作品绑定的阅读版文件；浏览器预览里没有本地文件，什么都不做
  if (command === "open_work_reading") return;
  // 打开本地路径：预览里没有系统关联程序，当无副作用处理（别让它走到末尾那句
  // 「本地文件功能请在 Tauri 程序中使用」的报错上 —— 详情页的「打开」按钮点了会弹红条）
  if (command === "open_local_path") return;
  if (command === "redownload_novel_txt") {
    // 真机是从 Pixiv 重抓正文写成 txt，这里只回一个像样的路径让界面能跑通；
    // __mockSlowReadingVersion 拖一下时间，好让无头脚本看清进度浮层
    if (window.__mockSlowReadingVersion) await new Promise((resolve) => setTimeout(resolve, window.__mockSlowReadingVersion));
    const work = previewWorks.find((item) => item.id === args.workId);
    return `D:\\400 个人\\小说\\已购版\\希儿\\${(work?.title || "示例作品").slice(0, 12)}.txt`;
  }
  if (command === "cleanup_redundant_previews") {
    const scan = { candidates: 3, ready: 2, skippedMissingFull: 1, cleaned: 2, recordOnly: 1, recycled: 5, recycleFailed: 0, imagesMoved: 1, coversMoved: 2, emptyDirs: 1 };
    if (!args.apply) return { ...scan, recycled: 0, imagesMoved: 0, coversMoved: 0, emptyDirs: 0 };
    return scan;
  }
  if (command === "download_reading_version") {
    if (window.__mockSlowReadingVersion) await new Promise((resolve) => setTimeout(resolve, window.__mockSlowReadingVersion));
    const format = args.format === "epub" ? "epub" : args.format === "pdf" ? "pdf" : "html";
    const work = previewWorks.find((item) => item.id === args.workId);
    const outputPath = `D:\\已购\\希儿.${format}`;
    if (work) {
      work.imageCount = work.imageCount || 4;
      work.hasImages = true;
      if (work.purchasedPath) work.purchasedPath = outputPath; else work.previewPath = outputPath;
    }
    return { format, outputPath, totalCount: 4, savedCount: 4, failedCount: 0, missingCount: 0, sizeBytes: format === "html" ? 0 : 3355443 };
  }
  if (command === "convert_work_to_epub") {
    if (window.__mockConvertError) throw window.__mockConvertError;
    const work = previewWorks.find((item) => item.id === args.workId);
    const skipped = Boolean(window.__mockConvertSkipped);
    const outputPath = "D:\\已购\\希儿.epub";
    if (work && !skipped) {
      if (work.purchasedPath) work.purchasedPath = outputPath; else work.previewPath = outputPath;
    }
    return {
      outputPath,
      title: work ? work.title : "希儿",
      paragraphs: 12,
      images: 2,
      chars: 1032,
      bytes: 2097152,
      skipped,
    };
  }
  if (command === "download_reading_versions") {
    // format 传空串＝跟随设置，这里也照着设置里选的走，方便浏览器里试用
    const format = args.format || (await invoke("get_app_settings")).syncImageFormat || "html";
    // 稍微等一下，好让进度浮层在浏览器预览里也能看清（真机上是真实耗时）
    await new Promise((resolve) => setTimeout(resolve, 700));
    return { format, exportedCount: args.workIds.length, skippedCount: 0, failedCount: 0, imageCount: args.workIds.length * 4, totalBytes: args.workIds.length * 3355443, lastPath: `D:\\已购\\希儿.${format}`, failedTitles: [] };
  }
  if (command === "auto_group_purchased_files") {
    const byCharacter = args.mode === "character";
    // v1.3.10：预览里"真的"给一篇补上完整版绑定 —— 无头脚本才能验"刷新后卡片立刻出现完整版角标"
    if (!byCharacter) {
      const bound = previewWorks.find((item) => item.id === 2);
      if (bound && !bound.purchasedPath) bound.purchasedPath = "D:\\已购\\夏日短篇集.epub";
    }
    return {
      autoMovedCount: byCharacter ? 0 : 3,
      manualSelections: [
        {
          filePath: "D:\\待分组\\【作者：雾海档案】希儿与布洛妮娅的假日.txt",
          fileName: "【作者：雾海档案】希儿与布洛妮娅的假日.txt",
          subDir: "",
          authorName: "雾海档案",
          matchedCharacters: byCharacter ? ["希儿", "布洛妮娅"] : [],
          candidates: [
            // 按角色匹配时后端不会给「推荐」（recommended 恒为 false），这里跟着一样，免得预览里看到假的默认勾选
            { authorId: 1, authorName: "雾海档案", workId: 1, workTitle: "（插画附+改编图文）～希儿&布洛妮娅", similarity: 74, recommended: !byCharacter, conflict: false, matchedCharacters: byCharacter ? ["希儿", "布洛妮娅"] : [], hasFullBound: false },
            // v1.3.69：已经绑过完整版的候选 —— 后端不会给它 recommended，前端也绝不预勾，
            // 这里保留 hasFullBound:true 用来验「已有完整版」标记确实画出来了
            { authorId: 2, authorName: "Mori", workId: 2, workTitle: "夏日短篇集", similarity: 38, recommended: false, conflict: true, matchedCharacters: [], hasFullBound: true },
          ],
        },
      ],
      unknownAuthorGroups: [
        { author: "藤原さくら", files: ["D:\\待分组\\【作者：藤原さくら】甘雨と旅人の夜.txt"] },
      ],
    };
  }
  if (command === "list_characters") {
    // 脚本要验角色名匹配的边角情况（典型是「长名吃掉短名」）时，用 `window.__extraCharacters`
    // 临时追加几条（形如 { game, name, aliases, enabled }）；内置这几条一个字都不动。
    const extra = Array.isArray(window.__extraCharacters) ? window.__extraCharacters : [];
    const all = previewCharacters.concat(extra);
    const games = previewCharacterGames.slice();
    all.forEach((entry) => { if (!games.includes(entry.game)) games.push(entry.game); });
    return games.map((game) => ({ game, characters: all.filter((entry) => entry.game === game) }));
  }
  if (command === "add_character") {
    if (previewCharacters.some((entry) => entry.game === args.game && entry.name === args.name)) throw new Error(`「${args.game}」里已经有「${args.name}」了`);
    previewCharacters.push({ id: previewCharacterNextId++, game: args.game, name: args.name, aliases: args.aliases || "", heat: 0, source: "user", enabled: true });
    if (!previewCharacterGames.includes(args.game)) previewCharacterGames.push(args.game);
    return;
  }
  if (command === "add_character_game") { if (!previewCharacterGames.includes(args.game)) previewCharacterGames.push(args.game); return; }
  if (command === "update_character") { const entry = previewCharacters.find((item) => item.id === args.id); if (entry) { entry.name = args.name; entry.aliases = args.aliases; entry.enabled = args.enabled; } return; }
  if (command === "delete_character") { previewCharacters = previewCharacters.filter((item) => item.id !== args.id); return; }
  if (command === "rename_character_game") {
    previewCharacters.forEach((entry) => { if (entry.game === args.game) entry.game = args.next; });
    previewCharacterGames = previewCharacterGames.map((game) => (game === args.game ? args.next : game));
    return;
  }
  if (command === "delete_character_game") {
    previewCharacters = previewCharacters.filter((entry) => entry.game !== args.game);
    previewCharacterGames = previewCharacterGames.filter((game) => game !== args.game);
    return;
  }
  if (command === "restore_builtin_characters") {
    // 预览里没有真正的内置表；脚本要断言"补回 N 个"就预置这个数字
    return typeof window.__restoreBuiltinResult === "number" ? window.__restoreBuiltinResult : 0;
  }
  if (command === "list_missing_author_ids") {
    // 预览里没有"销号"这个概念；脚本要验灰卡片就预置这个数组
    return Array.isArray(window.__missingAuthorIds) ? window.__missingAuthorIds : [];
  }
  // 同步前的作者状态探测。脚本用 window.__authorStatusById 预置某位作者的结果
  // （比如 { "3": { status: "retired", message: "…" } }）；没预置的一律当「正常」，
  // 否则预览里每次同步都会在第一步被拦下来。
  if (command === "check_pixiv_author") {
    const table = window.__authorStatusById || {};
    return table[args.authorId] || { status: "ok", message: "" };
  }
  // 补齐正文插图（设置页的维护工具）。脚本要验这条路就预置
  // window.__novelImageBackfillPending（待转换篇数）/ __novelImageBackfillOrphans（待清理目录数）
  // / __novelImageBackfillResult
  if (command === "novel_image_backfill_status") {
    return {
      pending: Number(window.__novelImageBackfillPending) || 0,
      orphans: Number(window.__novelImageBackfillOrphans) || 0,
    };
  }
  if (command === "backfill_novel_images") {
    if (typeof window.__novelImageBackfillResult === "function") return window.__novelImageBackfillResult();
    return window.__novelImageBackfillResult || { total: 0, updated: 0, cleaned: 0, failed: 0, imageCount: 0, cancelled: false, throttled: false, failedTitles: [] };
  }
  // Pixiv 收藏页（v1.2.27）：预览里给三种卡各一份样本，好看出作品卡 / 灰封面卡 / 已删卡的区别
  if (command === "list_pixiv_bookmarks") {
    return { items: previewBookmarks(), fetchedAt: window.__previewBookmarksFetchedAt || "" };
  }
  if (command === "refresh_pixiv_bookmarks") {
    // 预览里可以让这次刷新直接失败，用来验「失败要看得见」（无头校验用）。
    if (window.__previewBookmarkRefreshError) {
      return Promise.reject(new Error(String(window.__previewBookmarkRefreshError)));
    }
    window.__previewBookmarksFetchedAt = new Date().toISOString();
    const result = { total: 5, kept: 5, maskedKept: 1, maskedDropped: 0, coversCached: 0, fetchedAt: window.__previewBookmarksFetchedAt };
    // 预览里可以让这次刷新「挂着不返回」，好观察更新进度条（无头校验用）。
    const hold = Number(window.__previewBookmarkRefreshHold) || 0;
    if (hold > 0) return new Promise((resolve) => window.setTimeout(() => resolve(result), hold));
    return result;
  }
  // 收藏自动下载（v1.3.41）：预览里只记开关，不真下东西
  if (command === "get_pixiv_auto_download") return window.__previewAutoDownload !== false;
  if (command === "set_pixiv_auto_download") {
    window.__previewAutoDownload = Boolean(args.enabled);
    return window.__previewAutoDownload;
  }
  if (command === "download_missing_pixiv_bookmarks") {
    if (typeof window.__previewMissingDownload === "function") return window.__previewMissingDownload();
    return { total: 0, downloaded: 0, skipped: 0, failed: 0, failedNames: [], authorId: 0, cancelled: false };
  }
  if (command === "list_bookmark_author_options") {
    if (Array.isArray(window.__previewBookmarkAuthorOptions)) return window.__previewBookmarkAuthorOptions;
    return [
      { userId: "123771005", name: "某位作者", bookmarkCount: 3, existing: false, stray: false, firstTitle: "这是一个很长很长的作品标题，长到必须被省略号截断掉后面那一大截内容才放得下" },
      { userId: "123771006", name: "另一位作者", bookmarkCount: 1, existing: false, stray: false, firstTitle: "夜色" },
      { userId: "16208053", name: "雾海档案", bookmarkCount: 5, existing: true, stray: false, firstTitle: "雾海旧事" },
      { userId: "99900001", name: "散篇作者甲", bookmarkCount: 2, existing: true, stray: true, firstTitle: "散篇之一" },
    ];
  }
  if (command === "import_authors_from_bookmarks") {
    // 按勾了几位报数 —— 无头校验要能看出「勾掉的确实没被处理」
    const picked = (args.userIds || []).length;
    return { total: picked, created: Math.max(0, picked - 2), promoted: 1, skipped: 2, failed: 0, failedNames: [], newAuthorIds: picked ? [1] : [], cancelled: false };
  }
  if (command === "stray_summary") {
    // 转正过之后计数要跟着掉，否则「批量转正」在无头校验里看不出效果
    if (Array.isArray(window.__previewStrayWorks)) return { workCount: window.__previewStrayWorks.length, authorCount: new Set(window.__previewStrayWorks.map((work) => work.authorId)).size };
    return window.__previewStraySummary || { workCount: 4, authorCount: 3 };
  }
  if (command === "list_stray_works") {
    if (Array.isArray(window.__previewStrayWorks)) return window.__previewStrayWorks;
    return previewStrayWorks();
  }
  if (command === "promote_stray_authors") {
    const ids = (args.authorIds || []).map(Number);
    const current = Array.isArray(window.__previewStrayWorks) ? window.__previewStrayWorks : previewStrayWorks();
    window.__previewStrayWorks = current.filter((work) => !ids.includes(Number(work.authorId)));
    ids.forEach((id) => { const author = previewAuthors.find((item) => item.id === id); if (author) author.stray = false; });
    return ids.length;
  }
  if (command === "add_stray_from_url") {
    // 预览里没有真下载链路，直接回一份「下了一篇」的收尾统计（作者 id 给个假值，好验自动同步）
    if (window.__previewBookmarkDownloadError) return Promise.reject(new Error(String(window.__previewBookmarkDownloadError)));
    return { total: 1, downloaded: 1, skipped: 0, failed: 0, failedNames: [], authorId: 901, cancelled: false };
  }
  if (command === "bind_work_moving_to_purchased") return args.path;
  // 「新建作品」预览（v1.2.92）：脚本要验勾选清单就预置 window.__previewImportResult；
  // 没预置时按"一行一条、都没匹配到"回一份最小结果。
  if (command === "read_import_folder") {
    if (Array.isArray(window.__previewImportFolder)) return window.__previewImportFolder;
    return [];
  }
  if (command === "read_import_file") return Array.isArray(window.__previewImportLines) ? window.__previewImportLines : [];
  // v1.3.48：「文件」方式 —— 一次一个，脚本要验就预置 window.__previewImportSingle（一个路径数组）
  if (command === "read_import_single_file") {
    if (Array.isArray(window.__previewImportSingle)) return window.__previewImportSingle;
    return [];
  }
  if (command === "preview_import_bytes") {
    if (window.__previewImportResult) return window.__previewImportResult;
    return {
      candidates: (args.lines || []).map((line, index) => ({
        line, title: String(line).trim(), releaseDate: "", sourcePath: "", matchedWorkId: 0, matchedTitle: "", matchedScore: 0, matchedStrong: false,
      })).filter((item) => item.title).map((item, index) => ({ ...item, title: item.title || `第 ${index + 1} 行` })),
      invalidLines: [],
    };
  }
  if (command === "commit_import") {
    if (typeof window.__commitImportResult === "function") return window.__commitImportResult(args);
    const count = (args.selections || []).length;
    return { created: count, matched: 0, failed: 0 };
  }
  if (command === "relocate_author_works") return { moved: 0, missing: 0 };
  if (command === "clear_skipped_novels") return 0;
  if (command === "bind_series_bundle") return args.path;
  if (command === "bind_work_preview") return args.path;
  if (command === "bind_work_cover") {
    // v1.3.11：预览里"真的"换封面 —— 无头脚本验"绑定后封面 URL 立刻带缓存破坏参数"
    const work = previewWorks.find((item) => item.id === args.workId);
    if (work) work.coverPath = args.path;
    return args.path;
  }
  if (command === "list_bundles") return [];
  if (command === "match_author_series") return [];
  if (command === "relocate_lost_files") return { roots: 0, lost: 0, matched: [], unmatched: 0, ambiguous: 0, applied: 0 };
  if (command === "work_shared_file") {
    // v1.3.17「设置作者」：默认没有合集；要验合集弹框就预置 window.__forceSharedFile
    if (window.__forceSharedFile) return window.__forceSharedFile;
    return { shared: false, fileName: "", workCount: 1, otherTitles: [] };
  }
  if (command === "set_work_author") {
    window.__setWorkAuthorCalls = (window.__setWorkAuthorCalls || []).concat([{ workId: Number(args.workId), authorId: Number(args.authorId), includeBundle: Boolean(args.includeBundle) }]);
    const target = previewWorks.find((item) => item.id === Number(args.workId));
    const author = previewAuthors.find((item) => item.id === Number(args.authorId));
    if (target && author) { target.authorId = author.id; target.authorName = author.name; }
    return { authorId: Number(args.authorId), authorName: author ? author.name : "", purchasedPath: target ? (target.purchasedPath || "") : "", previewPath: target ? (target.previewPath || "") : "", coverPath: target ? (target.coverPath || "") : "", moved: 1, kept: 0, bundleWorks: args.includeBundle ? 8 : 1 };
  }
  if (command === "sync_pixiv_novels") {
    if (typeof window.__syncMockResult === "function") return window.__syncMockResult(args);
    return { downloadedCount: 0, reusedPreviewCount: 0, skippedExistingCount: 0, skippedDateCount: 0, skippedSizeCount: 0, failedCount: 0, failedReasons: [], throttled: false, cancelled: false, lastSyncAt: new Date().toISOString(), candidates: [], candidateTitles: [] };
  }
  // v1.2.95：批量同步前清零跨作者抓取累计游标（v1.3.15 起批量同步改「总数定档」，不再用它，保留兼容）
  if (command === "reset_pixiv_sync_batch_cursor") return undefined;
  // v1.3.15：两段式并行时「终止同步」会给多位在跑的作者发取消；预览里没有真任务，安静收下即可
  if (command === "cancel_pixiv_sync") return undefined;
  if (command === "clear_pixiv_preview_cache") return true;
  if (command === "open_work") { const work = previewWorks.find((item) => item.id === args.workId); if (work) { work.isNew = false; if (work.readState === 0) work.readState = 1; } return; }
  if (command === "open_external_url") { window.open(args.url, "_blank", "noopener,noreferrer"); return; }
  // 系统对话框（v1.3.18）：真机走真对话框；预览里没有，读验证脚本塞进来的假路径
  // （`window.__previewOpenPath` / `__previewSavePath`，不塞就返回 null ＝ 用户点了取消）。
  // 以前这里没有桩 —— 预览里点这类按钮会一路走到函数末尾那个 throw。
  if (command === "plugin:dialog|open") return window.__previewOpenPath ?? null;
  if (command === "plugin:dialog|save") return window.__previewSavePath ?? null;
  if (command === "open_search_site") {
    // 和 Rust 侧同一条规则：最后一个 = 后面的内容清掉，填进编码后的搜索词
    const index = String(args.url || "").lastIndexOf("=");
    const target = (index >= 0 ? String(args.url).slice(0, index + 1) : `${args.url}=`) + encodeURIComponent(String(args.keyword || "").trim());
    window.open(target, "_blank", "noopener,noreferrer");
    return target;
  }
  throw new Error("普通浏览器预览仅展示界面；本地文件功能请在 Tauri 程序中使用。");
}

const icon = (name, size = 18) => {
  const paths = {
    plus: '<path d="M12 5v14M5 12h14"/>',
    search: '<circle cx="11" cy="11" r="6"/><path d="m16 16 4 4"/>',
    settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.88l.06.06-2.04 2.04-.06-.06a1.7 1.7 0 0 0-1.88-.34 1.7 1.7 0 0 0-1.02 1.56V20h-2.88v-.09A1.7 1.7 0 0 0 10.9 18.4a1.7 1.7 0 0 0-1.88.34l-.06.06-2.04-2.04.06-.06A1.7 1.7 0 0 0 7.32 14.8 1.7 1.7 0 0 0 5.76 13.8H5.7v-2.88h.06a1.7 1.7 0 0 0 1.56-1.02A1.7 1.7 0 0 0 6.98 8l-.06-.06L8.96 5.9l.06.06a1.7 1.7 0 0 0 1.88.34 1.7 1.7 0 0 0 1.02-1.56V4.7h2.88v.06a1.7 1.7 0 0 0 1.02 1.56 1.7 1.7 0 0 0 1.88-.34l.06-.06 2.04 2.04-.06.06a1.7 1.7 0 0 0-.34 1.88 1.7 1.7 0 0 0 1.56 1.02h.06v2.88H21a1.7 1.7 0 0 0-1.6 1.2Z"/>',
    gear: '<polygon points="21 16 12 21 3 16 3 8 12 3 21 8 21 16"/><circle cx="12" cy="12" r="3"/>',
    heart: '<path d="M20.8 8.6c0 5.1-8.8 10.5-8.8 10.5S3.2 13.7 3.2 8.6A4.4 4.4 0 0 1 12 8a4.4 4.4 0 0 1 8.8.6Z"/>',
    star: '<path d="m12 4 2.5 5.1 5.6.8-4 4 .9 5.6-5-2.7-5 2.7.9-5.6-4-4 5.6-.8Z"/>',
    starFilled: '<path d="m12 4 2.5 5.1 5.6.8-4 4 .9 5.6-5-2.7-5 2.7.9-5.6-4-4 5.6-.8Z"/>',
    check: '<path d="m5 12 4 4L19 6"/>',
    x: '<path d="m7 7 10 10M17 7 7 17"/>',
    folder: '<path d="M3 6.7A1.7 1.7 0 0 1 4.7 5H10l2 2h7.3A1.7 1.7 0 0 1 21 8.7v9.6a1.7 1.7 0 0 1-1.7 1.7H4.7A1.7 1.7 0 0 1 3 18.3Z"/>',
    upload: '<path d="M12 16V4M7 9l5-5 5 5"/><path d="M5 20h14"/>',
    more: '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
    arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
    back: '<path d="M19 12H5M11 18l-6-6 6-6"/>',
    up: '<path d="m6 14.5 6-6 6 6"/>',
    down: '<path d="m6 9.5 6 6 6-6"/>',
    database: '<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v7c0 1.7 3.6 3 8 3s8-1.3 8-3V5M4 12v7c0 1.7 3.6 3 8 3s8-1.3 8-3v-7"/>',
    image: '<rect x="3" y="4" width="18" height="16" rx="1"/><circle cx="8.5" cy="9" r="1.5"/><path d="m21 15-4.5-4.5L7 20"/>',
    sync: '<path d="M20 7v5h-5"/><path d="M4 17v-5h5"/><path d="M6.1 9a7 7 0 0 1 11.8-2L20 9M4 15l2.1 2A7 7 0 0 0 17.9 15"/>',
    tag: '<path d="M20 13.5 13.5 20a2.1 2.1 0 0 1-3 0L4 13.5V4h9.5L20 10.5a2.1 2.1 0 0 1 0 3Z"/><circle cx="8.5" cy="8.5" r="1"/>',
    series: '<rect x="4" y="5" width="16" height="14" rx="1"/><path d="M8 3v4M16 3v4M8 11h8M8 15h5"/>',
    file: '<path d="M7 3h7l4 4v14H7z"/><path d="M14 3v5h5M10 13h5M10 16h5"/>',
    help: '<circle cx="12" cy="12" r="9"/><path d="M9.8 9a2.3 2.3 0 1 1 3.8 1.7c-.9.7-1.6 1.2-1.6 2.5"/><path d="M12 16h.01"/>',
    link: '<path d="M10 13a5 5 0 0 0 7.5.5l2-2A5 5 0 0 0 12.5 4.5l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-2 2A5 5 0 0 0 11.5 19.5l1.7-1.7"/>',
    copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/>',
    grip: '<circle cx="9.5" cy="6" r="1.5" fill="currentColor"/><circle cx="14.5" cy="6" r="1.5" fill="currentColor"/><circle cx="9.5" cy="12" r="1.5" fill="currentColor"/><circle cx="14.5" cy="12" r="1.5" fill="currentColor"/><circle cx="9.5" cy="18" r="1.5" fill="currentColor"/><circle cx="14.5" cy="18" r="1.5" fill="currentColor"/>',
    layers: '<path d="m12 3 9 5-9 5-9-5 9-5Z"/><path d="m3 13 9 5 9-5"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5.2l3.2 1.9"/>',
    user: '<circle cx="12" cy="8.2" r="3.4"/><path d="M5.5 20c.6-3.3 3.3-5.2 6.5-5.2s5.9 1.9 6.5 5.2"/>',
    // 「稍后再看」：书签。给了实心版是为了让「已经加进去了」一眼可辨
    bookmark: '<path d="M6 3.5h12a1 1 0 0 1 1 1V21l-7-4.6L5 21V4.5a1 1 0 0 1 1-1Z"/>',
    bookmarkFilled: '<path d="M6 3.5h12a1 1 0 0 1 1 1V21l-7-4.6L5 21V4.5a1 1 0 0 1 1-1Z"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5.6"/><path d="M12 7.7h.01"/>',
    download: '<path d="M12 4v12M7 11l5 5 5-5"/><path d="M5 20h14"/>',
    archive: '<rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8"/><path d="M10 12h4"/>',
    folderHeart: '<path d="M3 6.7A1.7 1.7 0 0 1 4.7 5H10l2 2h7.3A1.7 1.7 0 0 1 21 8.7v9.6a1.7 1.7 0 0 1-1.7 1.7H4.7A1.7 1.7 0 0 1 3 18.3Z"/><path d="M12 16.4c-1.8-1.2-2.8-2.4-2.8-3.6a1.5 1.5 0 0 1 2.8-.6 1.5 1.5 0 0 1 2.8.6c0 1.2-1 2.4-2.8 3.6Z"/>',
    filter: '<path d="M3.5 5.5h17l-6.6 7.7v5.6l-3.8 2.1v-7.7Z"/>',
    bookText: '<path d="M4 5.5A1.5 1.5 0 0 1 5.5 4H10a2 2 0 0 1 2 2 2 2 0 0 1 2-2h4.5A1.5 1.5 0 0 1 20 5.5v13a1.5 1.5 0 0 1-1.5 1.5H12a2 2 0 0 0-2 2 2 2 0 0 0-2-2H5.5A1.5 1.5 0 0 1 4 18.5Z"/><path d="M12 6v14"/>',
    // v1.2.96：系列卡片右键菜单要用的两个
    edit: '<path d="M4 20h4L19 9a2.1 2.1 0 0 0-3-3L5 17Z"/><path d="M14.5 6.5 17.5 9.5"/>',
    trash: '<path d="M4 7h16"/><path d="M9 7V5.5A1.5 1.5 0 0 1 10.5 4h3A1.5 1.5 0 0 1 15 5.5V7"/><path d="M6.5 7 7.4 19a1.5 1.5 0 0 0 1.5 1.4h6.2a1.5 1.5 0 0 0 1.5-1.4L17.5 7"/><path d="M10.5 11v5.5M13.5 11v5.5"/>',
  };
  // 名字以 Filled 结尾的图标用实心填充（如 starFilled）
  const fill = name.endsWith("Filled") ? "currentColor" : "none";
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="${fill}" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name]}</svg>`;
};

const appLogo = (size = 44) => `<svg width="${size}" height="${size}" viewBox="0 0 100 100" aria-hidden="true"><rect width="100" height="100" rx="25" fill="#1595E8"/><path fill="#fff" d="M25 14h27c21 0 34 13 34 33S73 80 52 80H41v10H25V14Zm16 16v34h10c11 0 18-6 18-17s-7-17-18-17H41Z"/><path d="M68 76c5-3 10-3 14 0v13c-4-3-9-3-14 0-5-3-10-3-14 0V76c4-3 9-3 14 0Z" fill="#1595E8" stroke="#fff" stroke-width="3.5" stroke-linejoin="round"/><path d="M68 76v13" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round"/></svg>`;

function escapeHtml(value = "") {
  return String(value).replace(/[&<>'"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" }[char]));
}

/** 把 href 还原成能直接访问的地址。Pixiv 给站外链接套了一层跳转页：
 *  `/jump.php?https%3A%2F%2Fallmylinks.com%2Fyunibobo` —— 问号后面是 urlencode 过的真地址。 */
function pixivLinkTarget(href) {
  const value = String(href || "").trim();
  if (!value) return "";
  if (/^https?:\/\//i.test(value)) return value;
  const query = value.split("?").slice(1).join("?");
  if (query) {
    try {
      const decoded = decodeURIComponent(query);
      if (/^https?:\/\//i.test(decoded)) return decoded;
    } catch { /* urlencode 坏了就按站内链接处理 */ }
  }
  return value.startsWith("/") ? `https://www.pixiv.net${value}` : "";
}

/**
 * 把 Pixiv 简介切成「文字 / 链接」片段。
 * Pixiv 的简介是 HTML（`<br />`、`<strong>`、`<a href="…">`），直接转义会把标签原样露在界面上。
 * 净化放在**显示层**（库里仍存 Pixiv 原文）：可逆，已经补抓回来的老数据也能一起救，
 * 不用为了这个再重抓一遍。
 */
function synopsisSegments(raw) {
  const source = String(raw ?? "").trim();
  if (!source) return [];
  // 绝大多数简介是纯文本，没标签也没实体就别走解析，免得把 `<3` 这种当标签吃掉
  if (!/[<&]/.test(source)) return [{ text: source.replace(/\r/g, "").replace(/\u00a0/g, " ") }];
  // `<br>` / `</p>` 这类带换行语义的标签先变成真换行：textContent 不会替它们插换行
  const prepared = source
    .replace(/<\s*br\s*\/?\s*>/gi, "\n")
    .replace(/<\s*\/\s*(?:p|div|section|li|tr|h[1-6])\s*>/gi, "\n");
  const segments = [];
  const pushText = (value) => { if (value) segments.push({ text: value.replace(/\r/g, "").replace(/\u00a0/g, " ") }); };
  try {
    const holder = new DOMParser().parseFromString(`<body>${prepared}</body>`, "text/html").body;
    const walk = (node) => {
      if (node.nodeType === 3) { pushText(node.nodeValue); return; }
      if (node.nodeType !== 1) return;
      if (node.tagName === "A") {
        const label = (node.textContent || "").replace(/\s+/g, " ").trim();
        const url = pixivLinkTarget(node.getAttribute("href"));
        // 文字为空时直接拿地址当文字，别渲染出一个看不见的链接
        if (url) segments.push({ text: label || url, url });
        else pushText(label);
        return;
      }
      if (node.tagName === "IMG") return; // 纯文本视图里图片没有落脚点，跳过
      node.childNodes.forEach(walk);
    };
    holder.childNodes.forEach(walk);
  } catch {
    pushText(prepared.replace(/<[^>]*>/g, ""));
  }
  return segments;
}

/** 简介的纯文本（长度判断 / 提示语用），链接只留文字。 */
function synopsisPlainText(raw) {
  return synopsisSegments(raw)
    .map((segment) => segment.text)
    .join("")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** 简介的显示用 HTML：文本照常转义，链接渲染成可点的 `<a>`（点了交给系统浏览器）。 */
function synopsisHtml(raw) {
  return synopsisSegments(raw)
    .map((segment) => {
      const body = escapeHtml(segment.text);
      if (!segment.url) return body;
      return `<a class="detail-link" href="${escapeHtml(segment.url)}" title="${escapeHtml(`在浏览器中打开：${segment.url}`)}" rel="noreferrer noopener">${body}</a>`;
    })
    .join("")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/\n/g, "<br>")
    .replace(/^(?:<br>)+|(?:<br>)+$/g, "");
}

/**
 * 本地绝对路径 → WebView 能加载的 URL。
 *
 * 浏览器预览（没有 `__TAURI_INTERNALS__`）里 `convertFileSrc` 会直接抛
 * `Cannot read properties of undefined`，而它是在 render 途中调的 —— 一抛就把
 * 整页渲染打断，`bootstrap` 兜到 catch 里就只剩「无法初始化资料库」。
 * 以前预览数据里封面、头像都是空的，走不到这儿；现在头像有值了就得兜住。
 *
 * 兜底给一张 1×1 透明图而不是空串：`<img src="">` 会去请求当前页面、露出一块破图，
 * 而且「有图 / 没图」这两条渲染分支在预览里就断了一条（无头验证断言不到）。
 */
const PREVIEW_ASSET_FALLBACK = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

/**
 * 要一个「保存到哪儿」。**浏览器预览里没有系统对话框**，`save()` 会直接抛，
 * 而它是在导出流程的半路上调的 —— 一抛就把整段导出打断（原来是未捕获的拒绝，
 * 无头验证根本走不到导出后面那几步）。
 *
 * 所以：真机走对话框；预览里读 `window.__previewSavePath`（验证脚本塞个假路径进去，
 * 不塞就返回 null ＝ 用户点了取消，流程正常收场而不是报错）。
 */
async function askSavePath(options) {
  if (window.__TAURI_INTERNALS__) return save(options);
  return window.__previewSavePath ?? null;
}

/**
 * 要一个「打开哪个文件 / 文件夹」。和 `askSavePath` 同一套路：**浏览器预览里没有系统
 * 对话框**，`open()` 会直接抛 —— 而它在导入流程的第一步，一抛就什么都验不到。
 * 预览里读 `window.__previewOpenPath`（脚本塞个假路径进去，不塞就返回 null ＝ 用户点了取消）。
 */
async function askOpenPath(options) {
  if (window.__TAURI_INTERNALS__) return open(options);
  return window.__previewOpenPath ?? null;
}

function asset(path) {
  if (!path) return "";
  try {
    return convertFileSrc(path) || "";
  } catch {
    return PREVIEW_ASSET_FALLBACK;
  }
}

function initials(name) {
  return (name || "新作者").trim().slice(0, 2);
}

function toast(message, tone = "info", duration = 3200) {
  const element = document.createElement("div");
  element.className = `toast toast-${tone}`;
  element.textContent = message;
  document.body.append(element);
  window.setTimeout(() => element.remove(), duration);
}

/**
 * 日期显示：库里 `works.release_date` 存的已经是 `YYYY-MM-DD`，但收藏接口给的 `createDate`
 * 是带时区的完整 ISO（`2025-05-16T20:30:20+09:00`）—— 不处理就会把整串原样画到卡片上。
 * 统一只取日期那一段；**不做时区换算**（Pixiv 自己按 JST 显示，跟它对齐）。
 */
function dateLabel(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "未解析日期";
  const match = raw.match(/^(\d{4}-\d{2}-\d{2})(?:[T ]|$)/);
  return match ? match[1] : raw;
}

function wordCountLabel(value) {
  if (!Number.isFinite(value) || value <= 0) return "";
  return `${new Intl.NumberFormat("zh-CN").format(value)} 字`;
}

/**
 * 卡片上「日期 · 字数 / 格式」里那半截。
 *
 * v1.2.97：字数排在格式名**左边**（用户要求「4380字 EPUB」）。后端对 EPUB 会
 * **同时**给出 wordCount 和 fileFormat（格式名不再被字数顶掉），所以这里两个都要画；
 * 其余格式（TXT / MOBI / PDF / HTML）后端只会给其中一个，`filter` 一过就还是单独一个。
 */
function workContentMeta(work) {
  const parts = [];
  if (work.wordCount) parts.push(`<span class="work-word-count">${wordCountLabel(work.wordCount)}</span>`);
  if (work.fileFormat) parts.push(`<span class="work-word-count">${escapeHtml(work.fileFormat)}</span>`);
  return parts.join(" ");
}

function syncLabel(value) {
  return value ? `上次同步 ${value.replace("T", " ").slice(0, 16)}` : "尚未同步";
}

async function refreshAuthors() {
  state.authors = await invoke("list_authors");
  // 「主页打不开」的作者 id：单独一条轻量命令，免得塞进 AuthorSummary 连累那两处查询的取列顺序
  state.missingAuthorIds = new Set(await invoke("list_missing_author_ids"));
  // 合集索引（v1.2.68）：跟作者一起刷新，同步/绑定之后自然会跟上
  await loadBundleIndex();
}

/**
 * 「完整版搜索网站」只在设置里改，但作品卡右键菜单要用它，
 * 所以启动时读一次缓存进 state，保存设置后再刷新，右键就不用等异步。
 * 这里顺手清洗一遍：老版本存下来的网址可能带着 searchid（清掉才有用）。
 */
async function loadSearchSites() {
  try {
    const settings = await invoke("get_app_settings");
    // 整份留着：启动时要不要自动查更新得看 autoCheckUpdate，不必再跑一趟
    state.settings = settings || {};
    state.searchSites = Array.isArray(settings?.searchSites)
      ? settings.searchSites.filter((site) => site?.name && site?.url).map((site) => ({ name: site.name, url: cleanSearchUrl(site.url) }))
      : [];
  } catch {
    state.settings = {};
    state.searchSites = [];
  }
}

async function refreshActiveAuthor() {
  await refreshAuthors();
  if (state.activeAuthor) {
    state.activeAuthor = state.authors.find((author) => author.id === state.activeAuthor.id) || state.activeAuthor;
  }
}

async function refreshWorks() {
  // 「散篇」页（v1.2.33）没有 activeAuthor，但工具栏复用了作品库那套筛选/排序/批量按钮 ——
  // 重查时换成散篇的数据源。放在函数里而不是各调用点分支：筛选、排序、批量收尾都走这里，一处兜住不漏。
  if (state.homeView === "stray") {
    await refreshStrayWorks();
    return;
  }
  if (!state.activeAuthor) return;
  // 融合作者（v1.3.61）：作品库页要并排显示组内每个账号的主页与同步状态
  state.authorAccounts = await invoke("author_accounts", { authorId: state.activeAuthor.id }).catch(() => []);
  // 「正文内容」档：列表不带搜索词（正文命中由前端按 hit 集合过滤），免得被当标题搜了
  const bodyMode = state.searchField === "body";
  state.works = await invoke("list_works", {
    authorId: state.activeAuthor.id,
    query: bodyMode ? "" : state.workQuery,
    searchField: bodyMode ? "title" : state.searchField,
    status: state.status,
    favoritesOnly: state.authorFavoritesOnly,
    imagesFilter: state.imagesFilter,
    collectionId: state.collectionFilter,
    sort: state.sort,
  });
  // 重新查过一遍就退回第一屏（v1.3.34 这页也分批了，换筛选还留着「已展开 600 张」很怪）
  resetListPager("works");
}

async function refreshAllWorks() {
  // 「正文内容」档：列表不带搜索词（正文命中由前端按 hit 集合过滤），免得被当标题搜了
  const bodyMode = state.searchField === "body";
  state.allWorks = await invoke("list_all_works", {
    query: bodyMode ? "" : state.allWorksQuery,
    searchField: bodyMode ? "title" : state.searchField,
    status: state.status,
    favoritesOnly: state.allWorksFavoritesOnly,
    imagesFilter: state.imagesFilter,
    collectionId: state.collectionFilter,
    sort: state.allWorksSort,
  });
  // 重新查过一遍就把瀑布流退回第一屏 —— 换了筛选条件还留着「已展开 600 张」很怪
  state.allWorksShown = ALL_WORKS_PAGE;
}

/**
 * 分批渲染的**通用**三件套（v1.3.34 起三页共用：「所有作品」/ 作者作品库 / 收藏夹）。
 *
 * 原来只有「所有作品」是分批的，逻辑写死在那一个地方；正文搜索去掉 200 篇截断之后，
 * 任何一页都可能要画上千张带片段的卡片，所以抽成通用的一套。
 * 每页只需要给出「哪个 state 键记已画多少」「这页最终要画几篇」。
 */
const LIST_PAGERS = {
  allWorks: { key: "allWorksShown", loadingKey: "allWorksLoadingMore" },
  works: { key: "worksShown", loadingKey: "worksLoadingMore" },
  collectionWorks: { key: "collectionWorksShown", loadingKey: "collectionWorksLoadingMore" },
};

/** 这页第一屏画几张（至少一批，避免出现「已显示 0 / 300」） */
function shownCountFor(pager, total) {
  const { key } = LIST_PAGERS[pager];
  return Math.min(total, Math.max(ALL_WORKS_PAGE, Number(state[key]) || ALL_WORKS_PAGE));
}

/** 重新查询后回到第一屏 —— 换了筛选还留着「已展开 600 张」很怪 */
function resetListPager(pager) {
  state[LIST_PAGERS[pager].key] = ALL_WORKS_PAGE;
}

/** 列表底部的「已显示 x / y 篇」+「再加载 N 篇」+ 哨兵；一页塞得下就不显示 */
function loadMoreFooter(pager, shownCount, total) {
  if (!total) return "";
  const remaining = total - shownCount;
  const action = pager === "collectionWorks"
    ? "load-more-collection-works"
    : pager === "works" ? "load-more-works" : "load-more-all-works";
  // 哨兵上标着这是哪个列表 —— 三页共用一个观察器，别把批错加到别的页上
  return `<div class="load-more-foot">
        <span class="load-more-count">已显示 <strong>${shownCount}</strong> / ${total} 篇</span>
        ${remaining > 0 ? `<button class="quiet-button" data-action="${action}">再加载 ${Math.min(ALL_WORKS_PAGE, remaining)} 篇</button>` : `<span class="load-more-done">到底了</span>`}
      </div>
      ${remaining > 0 ? `<div data-role="load-more-sentinel" data-pager="${pager}" class="load-more-sentinel" aria-hidden="true"></div>` : ""}`;
}

/**
 * 追加下一批。用 IntersectionObserver 而不是滚轮事件，是因为列表本身就在窗口里滚、
 * 没有独立滚动容器；哨兵元素进了视野就说明到底了。追加之后会重画整个列表，
 * 哨兵是新节点，`bindEvents()` 会重新挂上去 —— 如果那时哨兵仍在视野里（一屏放不下这么多张），
 * 会立刻再触发一次，于是连续滚到底就是平滑的无限加载。
 * 另外留一个「加载更多」按钮兜底：万一浏览器不支持/观察器没挂上，还能手点。
 */
async function loadMoreAllWorks() {
  await loadMorePage("allWorks", state.homeView === "allWorks" && !state.activeAuthor, visibleAllWorksCount());
}

async function loadMoreWorksPage() {
  await loadMorePage("works", Boolean(state.activeAuthor), visibleWorksCount());
}

async function loadMoreCollectionWorks() {
  await loadMorePage("collectionWorks", Boolean(state.activeCollection), visibleCollectionWorksCount());
}

async function loadMorePage(pager, active, total) {
  if (!active) return;
  const { key, loadingKey } = LIST_PAGERS[pager];
  if (state[loadingKey]) return;
  if ((Number(state[key]) || 0) >= total) return;
  state[loadingKey] = true;
  state[key] = shownCountFor(pager, total) + ALL_WORKS_PAGE;
  render();
  state[loadingKey] = false;
}

/** 「所有作品」当前筛选条件下总共还剩多少张要画（筛选口径和 renderAllWorks 完全一致） */
function visibleAllWorksCount() {
  return collapseSerialWorks(state.allWorks).filter(matchesReadFilter).filter(matchesAdvancedFilters).length;
}

/** 作者作品库最终要画几篇（口径和 renderWorks 一致：正文命中 → 序列折叠 → 各种筛选） */
function visibleWorksCount() {
  const body = bodySearchContext(state.workQuery);
  const filtered = collapseSerialWorks(state.works).filter(matchesReadFilter).filter(matchesAdvancedFilters);
  return (body ? filtered.filter((work) => body.hitMap.has(work.id)) : filtered).length;
}

/** 收藏夹最终要画几篇（口径和 renderCollectionWorks 一致） */
function visibleCollectionWorksCount() {
  const body = bodySearchContext(state.collectionQuery);
  const filtered = collapseSerialWorks(state.collectionWorks).filter(matchesReadFilter).filter(matchesAdvancedFilters);
  return (body ? filtered.filter((work) => body.hitMap.has(work.id)) : filtered).length;
}

function ensureLoadMoreObserver() {
  const sentinel = document.querySelector('[data-role="load-more-sentinel"]');
  if (!sentinel) {
    loadMoreObserver?.disconnect();
    loadMoreObserver = null;
    return;
  }
  if (!loadMoreObserver) {
    loadMoreObserver = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        if (document.querySelector('[data-role="load-more-sentinel"]') !== sentinel) return;
        // 哨兵上标着是哪个列表 —— 同一个观察器服务三页，别把批错加到别的页上
        const pager = sentinel.dataset.pager || "allWorks";
        if (pager === "works") loadMoreWorksPage();
        else if (pager === "collectionWorks") loadMoreCollectionWorks();
        else loadMoreAllWorks();
      },
      // 提前 600px 就开始取下一批，滚到底时基本已经接上了
      { rootMargin: "600px 0px" },
    );
  }
  // 每次重画都是新节点，旧的自然失效；断开再观察当前这个
  loadMoreObserver.disconnect();
  loadMoreObserver.observe(sentinel);
}

/**
 * 字数后台补算（v1.2.8）。一次要读几 MB 正文，所以放在启动后慢慢跑、不挡界面。
 * 传 0 只问「还剩几篇」，用这个把进度显示出来；算完就不再调了。
 * 失败就当没这回事 —— 卡片的字数、字数档筛选顶多少点东西，不该弹错误。
 *
 * `interactive`（v1.2.21）：同步刚补进来一批作品时传 true。那些作品的 `word_count`
 * 还是 -1（路径一变触发器就标回未算），而补算原本只在启动时跑一次 ——
 * 结果就是新同步的作品要等下次开软件才有字数。传 true 时算完重拉一遍当前列表，
 * 并把字数外科式补到卡片上（不整页重绘，理由见 `patchWorkWordCounts`）。
 */
async function fillWordCountsInBackground(interactive = false) {
  try {
    let changed = false;
    for (;;) {
      const progress = await invoke("refresh_word_counts", { limit: 120 });
      const remaining = Number(progress?.remaining ?? 0);
      const updated = Number(progress?.updated ?? 0);
      if (updated > 0) changed = true;
      if (remaining !== state.wordCountPending) {
        state.wordCountPending = remaining;
        // 只在筛选面板正开着的时候重画，免得平白把用户正在看的列表刷一遍
        if (state.filterPanelOpen && state.homeView !== "missingFull") render();
      }
      if (!progress || remaining <= 0 || !updated) break;
    }
    // 启动那次不刷屏；同步收尾那次才把字数补到卡片上，让它当场出现。
    // 注意是「重拉数据 + 外科式补 DOM」，**不是**整页 render() —— 见 patchWorkWordCounts 的注释。
    if (interactive && changed) {
      await refreshVisibleList();
      patchWorkWordCounts();
    }
  } catch (error) {
    console.log("字数补算跳过:", error);
  }
}

/**
 * 收藏 / 带图版这两个标记既影响作品卡，也影响作者卡上的统计（收藏数、带图版数），
 * 而「所有作品」与「作者作品库」用的是两份数据 —— 改完统一在这里补齐再重绘。
 *
 * 列表那半边和「详情弹窗里改完东西」的收尾是同一件事，直接复用
 * `refreshAfterDetailChange()`：它覆盖了全部列表页（作者库 / 系列 / 所有作品 /
 * 收藏夹 / 浏览历史 / 待补工作台 / 筛选模板），这里没必要再抄一份窄的。
 */
async function refreshAfterWorkFlagChange() {
  await refreshAfterDetailChange();
}

async function refreshCollections() {
  state.collections = await invoke("list_collections");
}

async function refreshAuthorCollections() {
  state.authorCollections = (await invoke("list_author_collections")) || [];
}

async function refreshAuthorCollectionAuthors() {
  if (!state.activeAuthorCollection) { state.authorCollectionAuthors = []; return; }
  state.authorCollectionAuthors = (await invoke("list_author_collection_authors", { collectionId: state.activeAuthorCollection.id })) || [];
}

async function refreshCollectionWorks() {
  if (!state.activeCollection) return;
  // 「正文内容」档：列表不带搜索词（正文命中由前端按 hit 集合过滤），免得被当标题搜了
  const bodyMode = state.searchField === "body";
  state.collectionWorks = await invoke("list_collection_works", {
    collectionId: state.activeCollection.id,
    query: bodyMode ? "" : state.collectionQuery,
    searchField: bodyMode ? "title" : state.searchField,
    status: state.status,
    imagesFilter: state.imagesFilter,
    alsoInCollectionId: state.collectionFilter,
    sort: state.collectionSort,
  });
  // 重新查过一遍就退回第一屏（v1.3.34）
  resetListPager("collectionWorks");
}

/**
 * 重新拉当前正在看的那个列表。高级筛选面板里那几档要在三个列表页都生效，
 * 而三个页面的数据源不是同一个 —— 收藏夹视图用的是 `list_collection_works`。
 * 之前这里写成「不是所有作品就 refreshWorks()」，在收藏夹视图里会静默什么都不做。
 */
async function refreshActiveList() {
  if (state.homeView === "collections" && state.activeCollection) await refreshCollectionWorks();
  else if (state.homeView === "allWorks" && !state.activeAuthor) await refreshAllWorks();
  else if (state.homeView === "watchLater" && !state.activeAuthor) await refreshWatchLater();
  else await refreshWorks();
}

async function refreshHistory() {
  state.history = await invoke("list_history", { query: state.historyQuery, limit: 0 });
}

/**
 * 「稍后再看」的数据源。顺手把 id 集合重建一遍 —— 卡片上那个书签按钮靠它翻面。
 */
async function refreshWatchLater() {
  state.watchLater = await invoke("list_watch_later", { query: state.watchLaterQuery, limit: 0 });
  state.watchLaterIds = new Set(state.watchLater.map((entry) => entry.work.id));
}

/**
 * 「待补完整版」工作台的数据源。
 *
 * 一次性把全库「没绑完整版」的作品拉回来（`list_missing_full` 已按作者 + 日期排好），
 * 前端再切两层：第一层按作者归堆、第二层才是某位作者的具体作品。
 * 状态切换（未处理 / 已找过·没有 / 不打算补）全在本地筛，不用重查 —— 只有在
 * 标完状态想刷新计数时才再拉一次。
 */
async function refreshMissingFull() {
  state.missingFull = await invoke("list_missing_full");
}

/* ============ 作品列表页的筛选状态：离开这页就复位（v1.2.32） ============ */

/**
 * 屏幕上这个作品列表页的「身份」。同一位作者的作品库和它的系列视图算同一页 ——
 * 在系列里来回走不该把刚设的筛选冲掉。
 */
function worksListIdentity() {
  if (state.activeAuthor) return `author:${state.activeAuthor.id}`;
  if (state.homeView === "collections" && state.activeCollection) return `collection:${state.activeCollection.id}`;
  if (state.homeView === "allWorks") return "allWorks";
  return null;
}

/**
 * 把作品列表页那排筛选按钮复位（用户要求：退出页面后就别再维持之前的状态）。
 *
 * 以前这些字段是全局共享的一份：在作者 A 点了「仅看带图版」，退出进作者 B **还亮着** ——
 * 看着就像作者 B 没几篇作品。现在凡是「进入某个作品列表页」之前都调它一次。
 *
 * 只复位**筛选条件**；排序（sort / collectionSort）和「显示角色名」不动 ——
 * 那是看片习惯，不是这次筛出来的条件。
 * ⚠️ 必须赶在重查数据之前调用，否则会出现「列表按旧条件拉回来、按钮却显示默认值」。
 */
function resetWorksListFilters() {
  state.workQuery = "";
  state.allWorksQuery = "";
  state.collectionQuery = "";
  state.authorFavoritesOnly = false;
  state.allWorksFavoritesOnly = false;
  state.imagesFilter = "all";
  state.serialLatestOnly = false;
  state.status = "all";
  state.readFilter = [];
  state.ratingFilter = [];
  state.wordsFilter = [];
  state.imageCountFilter = [];
  state.collectionFilter = 0;
  state.filterPanelOpen = false;
}

function render() {
  app.innerHTML = state.activeAuthor
    ? (state.seriesView ? renderSeriesView() : renderWorks())
    : (state.homeView === "allWorks" ? renderAllWorks()
      : state.homeView === "collections" ? renderCollections()
      : state.homeView === "history" ? renderHistory()
      : state.homeView === "watchLater" ? renderWatchLater()
      : state.homeView === "missingFull" ? renderMissingFull()
      : state.homeView === "filterViews" ? renderFilterViews()
      : state.homeView === "pixivBookmarks" ? renderPixivBookmarks()
      : state.homeView === "stray" ? renderStray()
      : state.homeView === "help" ? renderHelp() : renderAuthors());
  document.body.classList.toggle("is-bulk", Boolean(state.bulkMode));
  mountHelpDocument();
  // 系列作品页的搜索框（v1.2.70）：跟别的搜索框一个套路 —— 输入即筛、重画后把焦点还回去
  const seriesSearchBox = document.getElementById("series-search");
  if (seriesSearchBox) {
    seriesSearchBox.oncompositionstart = () => { seriesSearchBox.dataset.composing = "true"; };
    seriesSearchBox.oncompositionend = () => { seriesSearchBox.dataset.composing = "false"; };
    seriesSearchBox.oninput = (event) => {
      if (seriesSearchBox.dataset.composing === "true") return;
      state.seriesQuery = event.target.value;
      render();
      restoreSearchFocus("series-search");
    };
  }
  // 系列卡片右键菜单（v1.2.96）：重命名 / 删除系列。左键单击走 data-action="open-series-card"。
  // ⚠️ 防重绑用**独立标记** `seriesMenuBound`，绝不能占 `dataset.bound` ——
  // `bindEvents()` 里那个 `[data-action]` 循环正是靠 `bound` 判重，占了它这卡片的
  // **左键点击就永远绑不上**（现象：点系列卡片毫无反应，v1.2.96 踩过）。
  document.querySelectorAll(".series-card").forEach((card) => {
    if (card.dataset.seriesMenuBound) return;
    card.dataset.seriesMenuBound = "true";
    card.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      const series = state.seriesItems.find((item) => String(item.id) === card.dataset.seriesId);
      seriesCardMenu(series || { id: card.dataset.seriesId, title: card.dataset.seriesTitle || "", workCount: 0 });
    });
  });
  bindEvents();
  // 界面记忆的**唯一落盘点**：筛选、排序、搜索、切页最后都会走到这里，
  // 挂一处就够，加新筛选项不必再去追那十几处 data-action（详见「视图状态记忆」一节）
  scheduleViewStateSave();
  // 换页就把视口带回顶部。不这么做的话：`innerHTML` 换掉了、`scrollTop` 却还留着
  // 上一页的位置 —— 新列表要是也够长，浏览器不会夹它，于是一点进作品库就停在半空。
  // 判据用「桶」，所以点进任意作者的作品库、切到侧栏任何一页都从顶部开始；
  // 同一页内的刷新（筛选、排序、搜索、加载更多）桶没变，位置保持不动。
  const bucket = viewStateBucket();
  if (bucket !== renderedBucket) {
    renderedBucket = bucket;
    // v1.2.47：以前这里是**一律回顶**（防「换页后停在半空」）。但用户要的是
    // 「退出作品库再进去，还是上次那张卡」—— 所以改成：这个桶记过锚点就回到那张卡，
    // 没记过才回顶。不会停在半空：锚点是按**卡片**找的，卡片不在（被删/被筛掉）就自然退回顶部。
    restoreCardAnchor(bucket);
  }
}

function restoreSearchFocus(id) {
  window.requestAnimationFrame(() => {
    const input = app.querySelector(`#${id}`);
    if (!input) return;
    input.focus();
    const position = input.value.length;
    input.setSelectionRange(position, position);
  });
}

function findWork(workId) {
  const target = Number(workId);
  // v1.3.43：稍后再看页优先取本页这份对象。别的列表可能还留着同一 id 的旧对象，
  // 之前评分 / 标已读改的是旧对象，页面看起来没反应，切走再回来才刷新。
  if (state.homeView === "watchLater" && !state.activeAuthor) {
    const entry = state.watchLater.find((item) => item.work && item.work.id === target);
    if (entry) return entry.work;
  }
  // 待补工作台和正文搜索结果也要算进来：那儿的卡片和别处长得一模一样，少了它点标题
  // 只会弹「没找到这篇作品」—— 明明就在眼前。（稍后再看页目前只走「打开文件」，
  // 用不到查对象，但一并留着，免得以后给它加个「开详情」就踩这个坑。）
  // v1.3.10：**散篇页（state.strayWorks）也补进来** —— 用户在散篇库里右键，
  // 卡片明明在眼前，findWork 却找不到 → 右键静默无反应（2026-10-14 用户报的
  // 「最新添加的 2 个散篇右键弹不出详情」。渲染用哪份数据，这里就得收哪份）。
  return [...state.works, ...state.seriesItems, ...state.allWorks, ...state.collectionWorks, ...state.missingFull, ...state.strayWorks, ...state.history.map((entry) => entry.work), ...state.watchLater.map((entry) => entry.work), ...state.pixivBookmarks.filter((item) => item.work).map((item) => item.work)].find((work) => work.id === target);
}

async function openSeriesDetail(seriesId, seriesTitle, returnTo = "works") {
  state.seriesView = { kind: "detail", id: seriesId, title: seriesTitle, returnTo };
  state.seriesItems = await invoke("list_series_works", { authorId: state.activeAuthor.id, seriesId });
  render();
}

async function openAllWorksSeries(authorId, seriesId, seriesTitle) {
  const author = state.authors.find((item) => item.id === Number(authorId));
  if (!author) throw new Error("未找到该系列所属作者");
  state.activeAuthor = author;
  state.homeView = "allWorks";
  resetWorksListFilters();
  await openSeriesDetail(seriesId, seriesTitle, "allWorks");
}

/**
 * 从「所有作品」点卡片上的作者名 → 落到该作者的作品库（v0.3.67 用户要求）。
 * 进来先把这页的筛选一律复位（v1.2.32）：在「所有作品」里搜的词、点亮的「仅看带图版」
 * 带进作者库只会让人一脸问号 —— 看着像这位作者没几篇作品。
 */
async function openAuthorLibrary(authorId) {
  const author = state.authors.find((item) => item.id === Number(authorId));
  if (!author) { toast("没找到这位作者，先回作者库刷新一下", "error"); return; }
  // 记住来路：从「所有作品」进来的，返回按钮得回「所有作品」（v0.3.68）
  state.authorReturnTo = state.homeView === "allWorks" ? "allWorks" : null;
  state.activeAuthor = author;
  state.homeView = "authors";
  state.seriesView = null;
  state.seriesItems = [];
  resetWorksListFilters();
  await refreshWorks();
  render();
}

async function openSeriesLibrary() {
  state.seriesView = { kind: "overview" };
  state.seriesItems = await invoke("list_series", { authorId: state.activeAuthor.id });
  render();
}

async function closeSeriesView() {
  if (state.seriesView?.kind === "detail") {
    const returnTo = state.seriesView.returnTo;
    if (returnTo === "overview") {
      await openSeriesLibrary();
      return;
    }
    state.seriesView = null;
    state.seriesItems = [];
    if (returnTo === "allWorks") {
      state.activeAuthor = null;
      state.homeView = "allWorks";
      resetWorksListFilters();
      await refreshAllWorks();
    } else {
      await refreshWorks();
    }
    render();
    return;
  }
  state.seriesView = null;
  state.seriesItems = [];
  render();
}

function renderShell(content) {
  const authorLibraryActive = state.homeView === "authors" || Boolean(state.activeAuthor);
  return `<div class="app-shell">
    <aside class="side-rail">
      <div class="brand-mark" title="Pixiv小说下载管理器" aria-label="Pixiv小说下载管理器">${appLogo(44)}</div>
      <nav class="rail-nav">
        <button class="rail-button ${authorLibraryActive ? "is-active" : ""}" title="作者库" data-action="go-home">${icon("image", 20)}</button>
      </nav>
      <nav class="rail-nav rail-nav-secondary">
        <button class="rail-button ${state.homeView === "allWorks" && !state.activeAuthor ? "is-active" : ""}" title="\u6240\u6709\u4f5c\u54c1" data-action="go-all-works">${icon("database", 20)}</button>
        <button class="rail-button ${state.homeView === "pixivBookmarks" && !state.activeAuthor ? "is-active" : ""}" title="Pixiv 收藏" aria-label="Pixiv 收藏" data-action="go-pixiv-bookmarks">${icon("heart", 20)}</button>
        <button class="rail-button ${state.homeView === "collections" && !state.activeAuthor ? "is-active" : ""}" title="我的收藏" aria-label="我的收藏" data-action="go-collections">${icon("folderHeart", 20)}</button>
        <button class="rail-button ${state.homeView === "history" && !state.activeAuthor ? "is-active" : ""}" title="浏览历史" aria-label="浏览历史" data-action="go-history">${icon("clock", 20)}</button>
        <button class="rail-button ${state.homeView === "watchLater" && !state.activeAuthor ? "is-active" : ""}" title="稍后再看" aria-label="稍后再看" data-action="go-watch-later">${icon("bookmark", 20)}</button>
        <button class="rail-button ${state.homeView === "missingFull" && !state.activeAuthor ? "is-active" : ""}" title="待补完整版" aria-label="待补完整版" data-action="go-missing-full">${icon("archive", 20)}</button>
        <button class="rail-button ${state.homeView === "filterViews" && !state.activeAuthor ? "is-active" : ""}" title="筛选模板" aria-label="筛选模板" data-action="go-filter-views">${icon("star", 20)}</button>
        <button class="rail-button ${state.homeView === "help" && !state.activeAuthor ? "is-active" : ""}" title="帮助" aria-label="帮助" data-action="help">${icon("help", 20)}</button>
      </nav>
      <div class="rail-footer">
        ${appVersionBadge()}
        <button class="rail-button rail-settings-button" title="设置" aria-label="设置" data-action="settings">${icon("gear", 25)}<span>设置</span></button>
      </div>
    </aside>
    <main class="workspace">${content}</main>
  </div>${syncFloater()}${scrollJump()}${floatingBackButton()}`;
}

// 右下角的「回到顶部 / 滚到底部」：作者或作品很多时不用一路滚
/**
 * 左上角固定的「返回」（v1.2.45）。
 *
 * 之前试过把整个顶栏吸顶，太占竖向空间（用户 2026-10-12 否掉）—— 改成一个浮动按钮：
 * 固定在左上角、不占布局，滚到哪儿都能点。只在**有明确返回目标**的页面出现。
 */
function floatingBackTarget() {
  // 批量态下「返回」是退出批量（和顶栏那个按钮同一个语义，别让人在下面找不到）
  if (state.activeAuthor) {
    if (state.bulkMode) return { action: "bulk-mode", title: "退出批量操作" };
    // 系列详情（v1.2.71）：上一层是「系列作品」列表，不是作者库。
    // 原来这里一律回作者库，用户点浮动返回就被甩出去一整层。
    if (state.seriesView) return { action: "close-series-view", title: "返回系列作品" };
    return { action: state.authorReturnTo === "allWorks" ? "back-to-all-works" : "go-home", title: "返回作者库" };
  }
  if (state.activeCollection) return { action: "back-to-collections", title: "返回收藏夹" };
  if (state.homeView === "stray") {
    return state.bulkMode
      ? { action: "bulk-mode", title: "退出批量操作" }
      : { action: "go-home", title: "返回作者库" };
  }
  // 待补完整版的第二层（某位作者的缺口列表）：上一层是作者卡列表（v1.2.71 顺手补）
  if (state.homeView === "missingFull" && state.missingFullAuthorId) {
    return state.bulkMode
      ? { action: "bulk-mode", title: "退出批量操作" }
      : { action: "back-to-missing-authors", title: "返回作者列表" };
  }
  // 作者库首页 / 所有作品 / 历史这些是侧栏的一级页，没有"上一级"，不显示
  return null;
}

function floatingBackButton() {
  const target = floatingBackTarget();
  if (!target) return "";
  return `<button class="back-floater" data-action="${target.action}" title="${escapeHtml(target.title)}" aria-label="${escapeHtml(target.title)}">${icon("back", 20)}</button>`;
}

function scrollJump() {
  return `<div class="scroll-jump is-hidden" id="scroll-jump">
    <button class="icon-button" title="回到顶部" aria-label="回到顶部" data-action="scroll-top">${icon("up", 18)}</button>
    <button class="icon-button" title="滚到底部" aria-label="滚到底部" data-action="scroll-bottom">${icon("down", 18)}</button>
  </div>`;
}

function libraryScroller() {
  return document.scrollingElement || document.documentElement;
}

// 只有列表长到需要滚动时才显示按钮；已经在顶部/底部时把对应箭头置灰
function updateScrollJump() {
  const box = document.querySelector("#scroll-jump");
  if (!box) return;
  const scroller = libraryScroller();
  const maxScroll = scroller.scrollHeight - scroller.clientHeight;
  const scrollable = maxScroll > 60;
  box.classList.toggle("is-hidden", !scrollable);
  if (!scrollable) return;
  const top = scroller.scrollTop;
  const topButton = box.querySelector('[data-action="scroll-top"]');
  const bottomButton = box.querySelector('[data-action="scroll-bottom"]');
  if (topButton) topButton.disabled = top <= 4;
  if (bottomButton) bottomButton.disabled = top >= maxScroll - 4;
  // 同步进度浮层也在右下角，按钮组要抬到它上面，别互相压住
  const floater = document.querySelector("#sync-floater");
  box.style.setProperty("--floater-offset", `${floater ? Math.round(floater.getBoundingClientRect().height) + 12 : 0}px`);
}

function scrollLibraryTo(where) {
  const scroller = libraryScroller();
  window.scrollTo({ top: where === "bottom" ? scroller.scrollHeight : 0, behavior: "smooth" });
  // 平滑滚动走完再刷新一次按钮状态
  window.setTimeout(updateScrollJump, 450);
}

// 进度浮层右下角那个按钮：同步任务＝「终止同步」；批量下载阅读版＝「隐藏进度」
// （后端没有中断接口，隐藏只是把浮层收起来，任务继续跑，结束时照常弹结果提示）
function floaterFootButton(task) {
  const action = task.cancelAction || "cancel-pixiv-sync";
  const idle = task.cancelText || "终止同步";
  const busy = task.cancelAction ? idle : "正在终止…";
  return `<button class="quiet-button" data-action="${action}" data-floater-foot ${task.cancelling ? "disabled" : ""}>${task.cancelling ? busy : idle}</button>`;
}

// 单作者同步浮层里那行说明：还没进正文抓取时，显示的就是「检查作者主页」这一步 ——
// 这一步真的会连一次作者主页（`check_pixiv_author`），404 就等于「该用户已退会」。
function syncTaskTitle(task) {
  return task.title || (task.phase === "checking" ? "检查作者主页…" : "正在读取作品列表...");
}

// 后台同步进度浮层：同步不阻塞主界面，用户可继续浏览，右下角显示进度并可随时终止
// 单作者同步＝一根进度条；「同步所有作者」＝每位作者一行、各自一根进度条
function syncFloater() {
  const task = state.syncTask;
  if (!task) return "";
  // v1.3.7：收起态＝右下角一枚悬浮小球（点球展开；状态记在 task.collapsed 上，换新任务自动回展开）
  if (task.collapsed) return syncFloaterBall(task);
  if (task.authors) return batchSyncFloater(task);
  return `<div class="sync-floater" id="sync-floater">
    <div class="sync-floater-head">
      <strong>${icon("sync", 16)}<span id="sync-progress-label">${escapeHtml(task.label)}</span></strong>
      <span class="sync-floater-count" id="sync-progress-count">${syncCountText(task)}</span>
      <button class="sync-floater-fold" data-action="toggle-sync-floater">收起</button>
    </div>
    <progress id="sync-progress-bar" value="${task.current}" max="${Math.max(task.total, 1)}"></progress>
    <div class="sync-floater-foot">
      <p id="sync-progress-title" title="${escapeHtml(syncTaskTitle(task))}">${escapeHtml(syncTaskTitle(task))}</p>
      <div class="sync-floater-foot-row">
        <span class="sync-floater-eta" id="sync-progress-eta"></span>
        ${floaterFootButton(task)}
      </div>
    </div>
  </div>`;
}

/// 悬浮小球上的环形进度参数（球的渲染与它的精准更新共用一份计算，别两处各写一套）。
/// **球的环与展开态那根进度条同源（用户 2026-10-14：「根进度条完全一致就行了，
/// 只不过进度条是直线，悬浮窗是圈」）**：同一份 value / max 换算成环上的弧长。
/// 批量同步没有单根条，就用「已收尾作者数 + 正在跑那位的篇数比例」当整体进度。
function syncBallParts(task) {
  const total = Math.max(0, Number(task.total) || 0);
  const current = Math.min(Math.max(0, Number(task.current) || 0), total);
  const circumference = 2 * Math.PI * 15.5;
  let ratio;
  let tip;
  if (task.authors) {
    // v1.3.42：盘点段只按作者数，抓取段只按作品数 —— 两段各自是一条干净的进度，
    // 不再把「作者收尾 + 篇数零头」混进同一个分母里。
    const isFetch = task.phase === "fetch";
    const current = isFetch ? (task.fetchDone || 0) : (task.scanDone || 0);
    const total = isFetch ? (task.fetchTotal || 0) : (task.scanTotal || task.authors.length || 0);
    ratio = total > 0 ? Math.min(current / total, 1) : 0;
    tip = [task.label || "处理中", isFetch ? `已抓取 ${current} / ${total} 篇` : `已盘点 ${current} / ${total} 位作者`].join(" · ");
  } else {
    ratio = total > 0 ? current / total : 0;
    const counted = total > 0 ? `${current}/${total}${task.unit ? ` ${task.unit}` : ""}` : "";
    tip = [task.label || "处理中", counted, task.title || ""]
      .filter(Boolean)
      .join(" · ");
  }
  const dash = ratio * circumference;
  return { dash: dash.toFixed(1), circumference: circumference.toFixed(1), tip };
}

/// 收起态的悬浮小球（v1.3.7 用户要求「一般软件那种悬浮窗的小球」）：
/// 圆形按钮 + 一圈环形进度，点它展开回卡片。根节点挂着 `#sync-floater` 这个 id，
/// `updateSyncFloater` 靠它找到球、只更新进度环（不重绘主界面）。
function syncFloaterBall(task) {
  const { dash, circumference, tip } = syncBallParts(task);
  return `<button class="sync-ball" id="sync-floater" data-action="toggle-sync-floater" title="${escapeHtml(tip)}" aria-label="展开进度浮层">
    <svg class="sync-ball-ring" viewBox="0 0 36 36" aria-hidden="true">
      <circle class="sync-ball-track" cx="18" cy="18" r="15.5"></circle>
      <circle class="sync-ball-fill" cx="18" cy="18" r="15.5" stroke-dasharray="${dash} ${circumference}"></circle>
    </svg>
    <span class="sync-ball-icon">${icon("sync", 16)}</span>
  </button>`;
}

/**
 * 悬浮图标「每完成一格进度转一整圈」（v1.3.13 用户要求：不要从头到尾一直转 ——
 * 常驻旋转和进度没关系、整段看不出变化；改成进度每前进一格，图标恰好转一整圈）。
 *
 * 记数挂在任务对象上（`stageDone` / `stageKey`），换新任务自动从头计，重绘也不会丢；
 * 进度回退（阶段切换时 current 会重置）不计圈，阶段名变了补一圈 ——
 * 「抓取详情 → 下载封面」这种大步骤完成也能看到一下。
 * 一次事件跳过多格（并发抓取一次跳 6）最多连转两圈，防止突然狂转。
 * 动画用 WAAPI 现点现转：重绘出来的图标天然静止，不会自己转起来。
 */
function advanceStageSpin(task, box) {
  let units;
  let phaseKey;
  if (task.authors) {
    // 盘点一格 = 一位作者，抓取一格 = 一篇作品。
    units = task.phase === "fetch" ? (task.fetchDone || 0) : (task.scanDone || 0);
    phaseKey = task.phase || "";
  } else {
    units = Math.floor(Math.max(0, Number(task.current) || 0));
    phaseKey = String(task.title || "").replace(/\d+/g, "#");
  }
  if (task.stageDone === undefined) {
    // 第一次只记底账、不给圈 —— 开任务或换页面重画时别先转一下
    task.stageDone = units;
    task.stageKey = phaseKey;
    return;
  }
  let turns = 0;
  if (units > task.stageDone) turns = Math.min(units - task.stageDone, 2);
  else if (phaseKey !== task.stageKey) turns = 1;
  task.stageDone = units;
  task.stageKey = phaseKey;
  if (turns > 0) spinFloaterIcon(box, turns);
}

/// 现场起一段「转 N 整圈」动画。上一次没转完就取消重来（从中途角度接新圈会跳，取消最干脆）。
function spinFloaterIcon(box, turns) {
  const svg = box.querySelector(".sync-ball-icon svg") || box.querySelector(".sync-floater-head strong svg");
  if (!svg || typeof svg.animate !== "function") return;
  svg.getAnimations().forEach((animation) => animation.cancel());
  svg.animate([{ transform: "rotate(0deg)" }, { transform: `rotate(${turns * 360}deg)` }], {
    duration: 620 * turns,
    easing: "ease-in-out",
  });
}

// 右上角的计数文案。**跑完之后不能再按 `current / total` 报**：
// 计数是按待抓篇数算的，一篇都没抓到时 total 就是 0，于是永远停在「0 / 0」
// 或者「核对中」，看着像没跑完。收尾了就改说状态本身。
function syncCountText(task) {
  if (task.status === "pending") return "等待中";
  if (task.status === "checking") return "检查主页";
  if (task.status === "scanned") return task.total ? `待抓 ${task.total} 篇` : "已是最新";
  if (task.status === "done") return "核对完成";
  if (task.status === "throttled") return "已中断";
  if (task.status === "cancelled") return "已终止";
  if (task.status === "missing") return "已销号或封号";
  if (task.status === "failed") return "失败";
  // v1.3.46：插图压缩的分母是「这本里的图有几张」，还没数出来时别显示成 0 / 0
  if (task.kind === "epub-compress" && !task.total) return "正在读取插图…";
  return task.total ? `${task.current} / ${task.total}${task.unit ? ` ${task.unit}` : ""}` : "核对中";
}

// 这一行跑完了没有。等待中 / 正在检查作者主页 / 正在同步 / 已盘点待抓取，都不算跑完 ——
// 尤其 `checking` 是同步的前置阶段、`scanned` 是两段式的中间态，被当成跑完进度会乱。
function syncRowSettled(item) {
  return item.status !== "pending" && item.status !== "running" && item.status !== "checking" && item.status !== "scanned";
}

// 进度条的填充量。**跑完的行一律填满** ——
// 绿色是画在「已填充的部分」上的（`::-webkit-progress-value`），收尾时
// `value` 还停在 0 的话，整条都是灰底，绿色根本没机会画出来。
// 首帧渲染和后续增量更新都走这里，免得两处各写一份、改一处漏一处。
function syncRowProgress(item) {
  const max = Math.max(item.total, 1);
  return { value: syncRowSettled(item) ? max : Math.min(item.current, max), max };
}

// 批量同步时每一行的状态说明文字
function syncRowStatusText(item) {
  if (item.status === "pending") return "等待中";
  if (item.status === "checking") return item.note || "检查作者主页…";
  if (item.status === "scanned") return item.note || "已盘点，等待抓取";
  if (item.status === "running") return item.title || (item.total ? "正在读取作品列表..." : "正在核对作品列表...");
  if (item.status === "throttled") return item.note || "疑似被限流，已提前停止";
  if (item.status === "cancelled") return item.note || "已终止";
  if (item.status === "missing") return item.note || "主页打不开（可能已销号或封号），已跳过同步";
  if (item.status === "failed") return item.note || "同步失败";
  if (!item.total) {
    // 作者已被标成「已销号或封号」时别再说"已是最新" —— 那听着像"他没更新"（v1.2.62）
    const rowAuthorId = Number(item.authorId || item.id || 0);
    if (rowAuthorId && state.missingAuthorIds.has(rowAuthorId)) return "作者已销号或封号（Pixiv 上已经没有作品了）";
    return "已是最新，无新作品";
  }
  return item.note || "已完成";
}

// 把后端给的失败原因拼成一句人话（最多 3 条，多了用「等 N 条」收口）
function failureReasonText(reasons, failedCount) {
  const list = (reasons || []).filter(Boolean);
  if (!list.length) return "";
  const shown = list.slice(0, 3).join("；");
  return list.length > 3 ? `${shown} 等 ${list.length} 条` : shown;
}

// 批量同步浮层「正在抓取：xxx」的活动项。key 用作品 id / 作者 id 之外还要带 label：
// 抓取阶段显示作品名，盘点阶段（还不知道是哪篇）显示作者名。用数组而不是对象，
// 是因为要按「开始顺序」取最新一项来显示 —— 作品 id 是纯数字，做对象键会被
// JS 重排成升序，取最新的就取错了。
function syncActiveAdd(task, key, label) {
  if (!task.activeItems) task.activeItems = [];
  const id = String(key);
  const hit = task.activeItems.find((item) => item.key === id);
  if (hit) hit.count += 1;
  else task.activeItems.push({ key: id, label: String(label || id), count: 1 });
}

function syncActiveRemove(task, key) {
  const list = task.activeItems || [];
  const index = list.findIndex((item) => item.key === String(key));
  if (index >= 0) list.splice(index, 1);
}

// 按字符（不是 UTF-16 码元）截断，避免把 emoji / 生僻字切成半个。
function truncateLabel(text, limit) {
  const chars = Array.from(String(text || ""));
  if (chars.length <= limit) return chars.join("");
  return `${chars.slice(0, limit).join("")}…`;
}

// 一行放不下六个长标题：显示最新那篇，其余用「另 N 个」带过；
// 超长按字数截断，全文仍留在 title 属性里（鼠标停一下能看到）。
function syncActiveText(task, options = {}) {
  const items = task.activeItems || [];
  const head = task.phase === "fetch" ? "正在抓取" : "正在盘点";
  if (!items.length) return task.phase === "fetch" ? "准备开始抓取…" : "等待开始盘点…";
  const latest = items[items.length - 1];
  const label = options.full ? latest.label : truncateLabel(latest.label, 30);
  const rest = items.length > 1 ? `（另 ${items.length - 1} 个同时进行）` : "";
  return `${head}：${label}${rest}`;
}

function batchSyncFloater(task) {
  const isFetch = task.phase === "fetch";
  const current = isFetch ? (task.fetchDone || 0) : (task.scanDone || 0);
  const total = isFetch ? (task.fetchTotal || 0) : (task.scanTotal || task.authors.length || 0);
  const max = Math.max(total, 1);
  return `<div class="sync-floater is-batch" id="sync-floater">
    <div class="sync-floater-head">
      <strong>${icon("sync", 16)}<span id="sync-progress-label">${escapeHtml(task.label)}</span></strong>
      <span class="sync-floater-count" id="sync-progress-count">${current} / ${total}</span>
      <button class="sync-floater-fold" data-action="toggle-sync-floater">收起</button>
    </div>
    <div class="sync-floater-rows">
      <progress id="sync-progress-bar" value="${Math.min(current, max)}" max="${max}"></progress>
      <p class="sync-row-title" id="sync-progress-title" title="${escapeHtml(syncActiveText(task, { full: true }))}">${escapeHtml(syncActiveText(task))}</p>
    </div>
    <div class="sync-floater-foot">
      <p>${isFetch ? "按作品计数" : "按作者计数"}，可随时终止</p>
      <div class="sync-floater-foot-row">
        <button class="quiet-button" data-action="cancel-pixiv-sync" data-floater-foot ${task.cancelling ? "disabled" : ""}>${task.cancelling ? "正在终止…" : "终止同步"}</button>
      </div>
    </div>
  </div>`;
}

function updateSyncFloater() {
  const task = state.syncTask;
  const box = document.querySelector("#sync-floater");
  if (!task || !box) return;
  // v1.3.13：图标不再常驻旋转 —— 进度每前进一格（或大阶段切换）转一整圈，收起/展开两态同一个行为
  advanceStageSpin(task, box);
  // v1.3.7：收起态的小球只更新进度环与提示文字（不重绘主界面）
  if (task.collapsed) {
    const { dash, circumference, tip } = syncBallParts(task);
    const ring = box.querySelector(".sync-ball-fill");
    if (ring) ring.setAttribute("stroke-dasharray", `${dash} ${circumference}`);
    box.title = tip;
    return;
  }
  // 底部按钮：同步＝终止同步；批量下载阅读版＝隐藏进度
  const foot = box.querySelector("[data-floater-foot]");
  if (foot) {
    foot.disabled = Boolean(task.cancelling);
    foot.textContent = task.cancelling && !task.cancelAction ? "正在终止…" : task.cancelText || "终止同步";
  }
  if (task.authors) {
    const isFetch = task.phase === "fetch";
    const current = isFetch ? (task.fetchDone || 0) : (task.scanDone || 0);
    const total = isFetch ? (task.fetchTotal || 0) : (task.scanTotal || task.authors.length || 0);
    box.querySelector("#sync-progress-count").textContent = `${current} / ${total}`;
    box.querySelector("#sync-progress-label").textContent = task.label;
    const bar = box.querySelector("#sync-progress-bar");
    if (bar) {
      bar.max = Math.max(total, 1);
      bar.value = Math.min(current, Math.max(total, 1));
    }
    const title = box.querySelector("#sync-progress-title");
    if (title) {
      title.textContent = syncActiveText(task);
      title.title = syncActiveText(task, { full: true });
    }
    const footNote = box.querySelector(".sync-floater-foot p");
    if (footNote) footNote.textContent = `${isFetch ? "按作品计数" : "按作者计数"}，可随时终止`;
    return;
  }
  const bar = box.querySelector("#sync-progress-bar");
  bar.max = Math.max(task.total, 1);
  bar.value = Math.min(task.current, bar.max);
  // 文案必须和整块重绘时同一份（v1.3.46 插图压缩要给「张」、还没数出张数时也不能显示 0 / 0）
  const count = box.querySelector("#sync-progress-count");
  if (count) count.textContent = syncCountText(task);
  const title = box.querySelector("#sync-progress-title");
  title.textContent = syncTaskTitle(task);
  title.title = task.title || "";
  // 抓取间隔拉长时把「还要等多久」报出来 —— 否则进度条半天不动，看着像卡死了
  const eta = box.querySelector("#sync-progress-eta");
  if (eta) eta.textContent = task.eta ? `剩余约 ${formatDuration(task.eta)}` : "";
  box.querySelector("#sync-progress-label").textContent = task.label;
}

/** 秒数 → 「1 分 20 秒」/「2 小时 05 分」 */
function formatDuration(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  if (total < 60) return `${total} 秒`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes} 分 ${String(total % 60).padStart(2, "0")} 秒`;
  return `${Math.floor(minutes / 60)} 小时 ${String(minutes % 60).padStart(2, "0")} 分`;
}

/**
 * 帮助页 = docs/index.html 那份图文指南本体（用户要求：内容只维护一份，不再另做外置文档）。
 * 内容由 scripts/build-help-doc.mjs 从 docs/index.html 生成到 src/help-doc.js，
 * 配图生成到 public/help/images/，程序里按 help/images/xxx.png 取。
 *
 * 为什么套 Shadow DOM：这份指南自带一整套页面级 CSS（:root / body / h1 / img …），
 * 直接塞进应用里会和软件自己的样式互相打架（标题字号、背景、图片尺寸都会被顶掉），
 * 这也正是当初把帮助页挪到外面的原因。Shadow DOM 两头都隔开：指南的样式出不去，
 * 应用的样式也进不来，图片按自然比例显示。
 */
function renderHelp() {
  return renderShell(`
    <section class="help-content">
      <div class="help-doc" id="help-doc"></div>
    </section>`);
}

function mountHelpDocument() {
  const host = app.querySelector("#help-doc");
  if (!host || host.dataset.helpMounted === "true") return;
  host.dataset.helpMounted = "true";
  const shadow = host.attachShadow({ mode: "open" });
  shadow.innerHTML = `<style>${HELP_DOC_CSS}</style>${HELP_DOC_HTML.replace(/__APP_VERSION__/g, APP_VERSION)}`;
  shadow.addEventListener("click", async (event) => {
    const link = event.target.closest ? event.target.closest("a") : null;
    if (!link) return;
    const href = link.getAttribute("href") || "";
    // 目录和正文里「见第 3 节」这类锚点：Shadow DOM 里的元素浏览器找不到，自己滚
    if (href.startsWith("#")) {
      event.preventDefault();
      const target = shadow.getElementById(href.slice(1));
      if (target) target.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
    if (/^https?:/i.test(href)) {
      event.preventDefault();
      try {
        await invoke("open_external_url", { url: href });
      } catch (error) {
        toast(`无法打开链接：${error}`, "error");
      }
    }
  });
}

async function openExternalUrl(url) {
  if (!/^https?:\/\//i.test(url || "")) throw new Error("仅支持在浏览器中打开 HTTP 或 HTTPS 链接");
  await invoke("open_external_url", { url });
}

function authorAliasList(aliases) {
  const items = String(aliases || "").split("|").map((alias) => alias.trim()).filter(Boolean);
  if (!items.length) return "";
  return `<div class="author-aliases">${items.map((alias) => `<span>${escapeHtml(alias)}</span>`).join("")}</div>`;
}

// 作者搜索：名称和别名任一命中就算匹配
function authorMatchesQuery(author, query) {
  if (!query) return true;
  if (author.name.toLowerCase().includes(query)) return true;
  return String(author.aliases || "").split("|").some((alias) => alias.trim().toLowerCase().includes(query));
}

/**
 * 作者卡拖动排序（v0.3.69）：按住卡片上的拖动按钮约 0.2 秒进入拖动态，再挪到目标位置松手。
 * 顺序存到 `authors.sort_order`（1..n），全都没手动排过时是 0 → 仍按名字排。
 */
const AUTHOR_DRAG_HOLD_MS = 200;
let authorDragSession = null;

/** 拖动态下把卡片按指针位置挪到对应槽位：指针在哪张卡之前就插到它前面 */
function authorDragTarget(grid, dragged, x, y) {
  return [...grid.querySelectorAll(".author-card")].find((card) => {
    if (card === dragged) return false;
    const rect = card.getBoundingClientRect();
    if (y < rect.top) return true;        // 指针在这张卡上方 → 插它前面
    if (y > rect.bottom) return false;    // 指针在下方 → 继续往后找
    return x < rect.left + rect.width / 2; // 同一行：比左右
  }) || null;
}

/**
 * 长按到点：把卡片「拎起来」。
 * 克隆一张同尺寸的浮层挂在 body 上跟着指针走（fixed 定位，不受滚动影响），
 * 原卡片留在网格里淡化成占位槽 —— 这样既不破坏布局，松手时也不用重建 DOM。
 */
function liftAuthorCard() {
  const session = authorDragSession;
  if (!session || session.armed) return;
  const { card, grid } = session;
  if (!card.isConnected) { authorDragSession = null; return; }
  // 先把原卡片变成占位槽，再按槽位坐标立浮层 —— 卡片 hover 时会上浮 2px，
  // 若按旧坐标摆浮层就会跟槽位错开一小截。读坐标前临时掐掉过渡，
  // 不然量到的是"还在往槽位滑"的中间位置。
  card.style.transition = "none";
  card.classList.add("is-dragging");
  grid.classList.add("is-sorting");
  document.body.classList.add("is-author-dragging");
  const rect = card.getBoundingClientRect();
  card.style.transition = "";
  const ghost = document.createElement("div");
  ghost.className = "author-drag-ghost";
  ghost.style.left = `${rect.left}px`;
  ghost.style.top = `${rect.top}px`;
  ghost.style.width = `${rect.width}px`;
  ghost.style.height = `${rect.height}px`;
  const inner = card.cloneNode(true);
  inner.classList.add("author-drag-inner");
  // 克隆体只是个跟着指针走的影子：去掉占位槽样式，但保留 data-bound，
  // 免得它被当成真卡片重复绑事件
  inner.classList.remove("is-dragging");
  ghost.appendChild(inner);
  document.body.appendChild(ghost);
  // 抓取点相对卡片左上角的偏移：拖起来时指针在哪，卡片就跟着保持在哪
  session.armed = true;
  session.ghost = ghost;
  session.grabX = session.startX - rect.left;
  session.grabY = session.startY - rect.top;
  // 让"拎起来"那一下有个放大的过渡（下一帧再加类，否则 transition 不会跑）
  requestAnimationFrame(() => ghost.classList.add("is-lifting"));
  moveAuthorGhost(session.startX, session.startY);
}

/** 浮层跟手：位移走 transform，避免每帧改 left/top 触发重排 */
function moveAuthorGhost(x, y) {
  const session = authorDragSession;
  if (!session?.ghost) return;
  const offsetX = x - session.grabX - parseFloat(session.ghost.style.left || "0");
  const offsetY = y - session.grabY - parseFloat(session.ghost.style.top || "0");
  session.ghost.style.transform = `translate3d(${offsetX}px, ${offsetY}px, 0)`;
}

/**
 * 换位 + FLIP 让位动画：先把每张卡当前的位置记下来，插完 DOM 再按差值把它们
 * 「瞬移回原位」然后过渡到新位置 —— 于是别的卡片是滑过去的，不是啪一下跳过去。
 */
function reorderAuthorCards(grid, card, target) {
  const cards = [...grid.querySelectorAll(".author-card")];
  const before = new Map(cards.map((item) => [item, item.getBoundingClientRect()]));
  if (target) grid.insertBefore(card, target); else grid.appendChild(card);
  cards.forEach((item) => {
    if (item === card) return;
    const previous = before.get(item);
    const current = item.getBoundingClientRect();
    const offsetX = previous.left - current.left;
    const offsetY = previous.top - current.top;
    if (!offsetX && !offsetY) return;
    item.style.transition = "none";
    item.style.transform = `translate(${offsetX}px, ${offsetY}px)`;
    requestAnimationFrame(() => {
      item.style.transition = "transform .2s cubic-bezier(.2,.7,.3,1)";
      item.style.transform = "";
    });
    window.setTimeout(() => {
      if (item.isConnected) { item.style.transition = ""; item.style.transform = ""; }
    }, 260);
  });
}

/** 松手：浮层原地缩小淡出（像"放下去了"），提交失败则把顺序还原 */
function dropAuthorGhost(session, commit) {
  const ghost = session.ghost;
  session.ghost = null;
  if (!ghost) return;
  if (!commit) { ghost.remove(); return; }
  ghost.classList.remove("is-lifting");
  ghost.classList.add("is-dropping");
  window.setTimeout(() => ghost.remove(), 200);
}

async function finishAuthorDrag(commit) {
  const session = authorDragSession;
  authorDragSession = null;
  if (!session) return;
  window.clearTimeout(session.timer);
  dropAuthorGhost(session, commit);
  session.card.classList.remove("is-dragging");
  session.grid.classList.remove("is-sorting");
  document.body.classList.remove("is-author-dragging");
  const grid = session.card.parentElement;
  if (!grid) return;
  if (!commit) {
    // 中途被打断（系统抢走指针）→ 顺序还原回去，别留个半拉子顺序
    const byId = new Map([...grid.querySelectorAll(".author-card")].map((card) => [Number(card.dataset.authorId), card]));
    session.orderBefore.forEach((id) => { const card = byId.get(id); if (card) grid.appendChild(card); });
    return;
  }
  const ids = [...grid.querySelectorAll(".author-card")].map((card) => Number(card.dataset.authorId));
  // 原地长长按一下、位置没动就别白写一次库
  if (ids.join(",") === session.orderBefore.join(",")) return;
  await commitAuthorOrder(ids);
}

/** 把当前可见（可能被搜索/筛选过）的新顺序合并进完整顺序，再整体存库 */
async function commitAuthorOrder(visibleIds) {
  const all = state.authors.map((author) => author.id);
  const visible = new Set(visibleIds);
  const slots = all.reduce((list, id, index) => (visible.has(id) ? [...list, index] : list), []);
  const next = all.slice();
  slots.forEach((slot, index) => { next[slot] = visibleIds[index]; });
  try {
    await invoke("set_author_order", { authorIds: next });
    const byId = new Map(state.authors.map((author) => [author.id, author]));
    state.authors = next.map((id) => byId.get(id)).filter(Boolean);
    render();
  } catch (error) {
    toast(`保存作者顺序失败：${error}`, "error");
    await refreshAuthors();
    render();
  }
}

function renderAuthors() {
  const query = state.authorQuery.trim().toLowerCase();
  // 「散篇」作者不画卡（用户要求）：它们只是下作品时给陌生作者建的落脚点，
  // 统一归到列表末尾那张「散篇」卡里，别把作者库塞满一次性作者。
  const authors = state.authors.filter((author) => !author.stray && !author.mergedInto && (!state.authorsStarredOnly || author.starred) && authorMatchesQuery(author, query));
  const cards = authors.map((author) => `
    <article class="author-card${author.starred ? " is-starred" : ""}${state.missingAuthorIds.has(author.id) ? " is-missing" : ""}" data-author-id="${author.id}" tabindex="0">
      <div class="author-avatar-wrap">
        ${authorAvatar(author)}
        ${author.newCount > 0 ? `<span class="author-new-badge" title="上次同步之后新收进来、还没点开看过的 ${author.newCount} 篇作品">${author.newCount > 99 ? "99+" : author.newCount}</span>` : ""}
        ${state.missingAuthorIds.has(author.id) ? `<span class="author-missing-badge" title="Pixiv 上找不到这个作者主页（多半已销号或封号）。下次同步若能读到作品列表，会自动摘掉这个标记。">已销号或封号</span>` : ""}
      </div>
      <div class="author-card-body">
        <div class="author-card-title-row"><h2>${escapeHtml(author.name)}</h2>${state.authorBulkMode ? `<button class="selection-badge ${state.selectedAuthorIds.has(author.id) ? "is-selected" : ""}" title="${state.selectedAuthorIds.has(author.id) ? "取消选择" : "选择这位作者"}" data-action="toggle-author-select" data-author-id="${author.id}">${state.selectedAuthorIds.has(author.id) ? icon("check", 16) : ""}</button>` : `<div class="author-card-actions"><button class="icon-button card-drag" title="长按拖动，调整作者顺序" aria-label="长按拖动调整顺序">${icon("grip", 17)}</button><button class="icon-button card-star${author.starred ? " is-on" : ""}" title="收藏到…（作者收藏夹）" data-action="pick-author-collections" data-author-id="${author.id}">${icon(author.starred ? "starFilled" : "star", 17)}</button><button class="icon-button card-edit" title="编辑作者" data-action="edit-author" data-author-id="${author.id}">${icon("more", 18)}</button></div>`}</div>
        ${authorAliasList(author.aliases)}
        <dl class="author-stats"><div><dt>作品</dt><dd>${author.workCount}</dd></div><div><dt>完整版</dt><dd>${author.purchasedCount}</dd></div><div><dt>带图版</dt><dd>${author.imagesCount || 0}</dd></div><div><dt>收藏</dt><dd>${author.favoriteCount}</dd></div></dl>
        <p class="author-sync-note" title="${author.pixivLastSyncAt ? escapeHtml(author.pixivLastSyncAt) : "还没有同步记录"}">Pixiv ${escapeHtml(syncLabel(author.pixivLastSyncAt))}</p>
        ${author.accounts > 0 ? `<p class="author-merge-note" title="这位作者是由 ${author.accounts} 个账号融合成的：主页并排显示，同步按账号逐个跑">${author.accounts} 个账号融合</p>` : ""}
      </div>
      <div class="card-enter">${icon("arrow", 18)}</div>
    </article>`).join("");

  return renderShell(`
    <section class="topbar">
      <div><p class="section-kicker">私人作品档案</p><h1>作者库</h1></div>
      <div class="topbar-actions">
        ${state.authorBulkMode
          ? `<button class="quiet-button" data-action="author-bulk-mode">退出批量选择</button>`
          : `<button class="icon-text-button" data-action="author-bulk-mode" title="进批量选择：勾选作者后，可以把他们名下的作品一起导出">${icon("more", 18)}<span>批量操作</span></button>
        <button class="icon-text-button" data-action="author-merge-start" title="把同一个人的几个马甲账号合成一位作者（只需勾选、给它起个名字）">${icon("folder", 18)}<span>作者融合</span></button>
        <button class="icon-text-button" data-action="auto-group">${icon("upload", 18)}<span>完整版自动匹配</span></button>
        <button class="icon-text-button" data-action="auto-group-by-author">${icon("folder", 18)}<span>指定作者自动匹配</span></button>
        <button class="icon-text-button" data-action="sync-all-authors">${icon("sync", 18)}<span>同步所有作者</span></button>
        <button class="icon-text-button" data-action="import-bookmark-authors">${icon("heart", 18)}<span>从pixiv收藏新增作者</span></button>
        <button class="icon-text-button" data-action="add-stray">${icon("download", 18)}<span>添加散篇</span></button>
        <button class="primary-button" data-action="new-author">${icon("plus", 18)}<span>新增作者</span></button>`}
      </div>
    </section>
    <section class="authors-content">
      <div class="authors-toolbar">
        <label class="search-field"><span>${icon("search", 19)}</span><input id="author-search" type="search" placeholder="搜索作者" value="${escapeHtml(state.authorQuery)}" autocomplete="off"></label>
        <button class="icon-text-button star-filter${state.authorsStarredOnly ? " is-active" : ""}" data-action="authors-starred-only" title="只显示已经收藏的作者">${icon(state.authorsStarredOnly ? "starFilled" : "star", 17)}<span>作者收藏</span></button>
      </div>
      ${state.authorBulkMode ? authorBulkBar(authors) : ""}
      <div class="section-row"><p>${authors.length ? `共 ${authors.length} 位作者${state.authorsStarredOnly ? "（只看收藏作者）" : ""}` : ""}</p></div>
      <div class="author-grid">${cards || (state.authors.length ? renderNoMatchedAuthors() : renderEmptyAuthors())}${query || state.authorsStarredOnly ? "" : strayCard()}</div>
    </section>`);
}

/** 作者库末尾那张「散篇」入口卡：下作品时自动给陌生作者建的位置。 */
function strayCard() {
  const workCount = Number(state.straySummary?.workCount) || 0;
  const authorCount = Number(state.straySummary?.authorCount) || 0;
  if (!workCount) return "";
  return `
    <article class="author-card is-stray-card" data-action="open-stray" tabindex="0" role="button" title="这些作品所属的作者还没建成正式作者，先放在这里">
      <div class="author-avatar-wrap"><span class="stray-card-icon">${icon("folder", 24)}</span></div>
      <div class="author-card-body">
        <div class="author-card-title-row"><h2>散篇</h2></div>
        <p class="author-stray-note">下作品时自动给陌生作者建的位置。想正式留下哪位，去「从 pixiv 收藏新增作者」把他转正。</p>
        <dl class="author-stats"><div><dt>作品</dt><dd>${workCount}</dd></div><div><dt>作者</dt><dd>${authorCount}</dd></div></dl>
      </div>
      <div class="card-enter">${icon("arrow", 18)}</div>
    </article>`;
}

function renderEmptyAuthors() {
  return `<div class="empty-state"><div class="empty-icon">${icon("image", 26)}</div><h2>还没有作者</h2><p>建立第一位作者后，即可导入作品并绑定本地文件。</p><button class="primary-button" data-action="new-author">${icon("plus", 18)}<span>新增作者</span></button></div>`;
}

// 有作者但被搜索词或「作者收藏」筛空了
function renderNoMatchedAuthors() {
  const onlyStarred = state.authorsStarredOnly;
  return `<div class="empty-state"><div class="empty-icon">${icon(onlyStarred ? "star" : "search", 26)}</div><h2>${onlyStarred ? "还没有收藏的作者" : "没有匹配的作者"}</h2><p>${onlyStarred ? "点作者卡右上角的星标，即可收藏这位作者。" : "换个关键词试试，或清空搜索框。"}</p>${onlyStarred ? `<button class="primary-button" data-action="authors-starred-only">${icon("x", 18)}<span>显示全部作者</span></button>` : ""}</div>`;
}

// 作品卡上只有「封面图」和「标题」带 work-open 类，只有点这两处才会打开文件
function workCover(work) {
  if (work.coverPath) {
    // v1.3.11：刚换过封面的作品带一个缓存破坏参数 —— 换封面往往是同名覆盖（路径不变），
    // 浏览器/WebView 会拿缓存里的旧图，不退出重进看不到新封面（用户 2026-10-14 报的）。
    const bust = state.coverBusts[work.id] ? `?t=${state.coverBusts[work.id]}` : "";
    return `<img class="work-open" src="${asset(work.coverPath)}${bust}" alt="${escapeHtml(work.title)} 的封面" loading="lazy" onerror="this.closest('.work-cover')?.classList.add('is-missing');this.remove()">`;
  }
  return `<div class="cover-placeholder work-open"><span>${icon("image", 28)}</span><small>暂无封面</small></div>`;
}

function workSeries(work) {
  if (!work.seriesId || !work.seriesTitle) return "";
  return `<button class="work-series" title="查看系列：${escapeHtml(work.seriesTitle)}" data-action="open-series" data-series-id="${escapeHtml(work.seriesId)}" data-series-title="${escapeHtml(work.seriesTitle)}">${icon("series", 13)}<span>${escapeHtml(work.seriesTitle)}</span></button>`;
}

function allWorkSeries(work) {
  if (!work.seriesId || !work.seriesTitle) return "";
  return `<button class="work-series" title="查看系列：${escapeHtml(work.seriesTitle)}" data-action="open-all-series" data-author-id="${work.authorId}" data-series-id="${escapeHtml(work.seriesId)}" data-series-title="${escapeHtml(work.seriesTitle)}">${icon("series", 13)}<span>${escapeHtml(work.seriesTitle)}</span></button>`;
}

// 连载作品判定：连载合集的标题必然包含「数字-数字」区间结构（如「斗破苍穹7-10」），
// 区间后面不管跟什么说明文字（（完结）、精校版、连载中…）都一律忽略，前缀相同即视为同一部连载
function serialPrefixOf(raw) {
  return String(raw || "").replace(/[\s\-_·：:（(【\[《「『]+$/g, "").trim().toLowerCase();
}

function serialGroupInfo(title) {
  const text = String(title || "").trim();
  if (!text) return null;
  // 形如「2025-10-05 某作品」的日期开头标题不参与分组，避免按年月误合并
  if (/^\d{4}\s*[-/.年]\s*\d{1,2}\s*[-/.月]\s*\d{1,2}/.test(text)) return null;

  // 情形一：含「数字-数字」区间，取区间上界，后面跟什么都无所谓
  const range = text.match(/^(.*?)[\s\-_·：:]*(\d+)\s*[-~—－〜到至]\s*(\d+)/);
  if (range) {
    const prefix = serialPrefixOf(range[1]);
    const number = Number(range[3]);
    if (prefix && Number.isFinite(number)) return { prefix, number };
  }

  // 情形二：没有区间时，退回到「标题以数字结尾」，此时要求尾部只剩标点，避免误判
  const single = text.match(/^(.*?)[\s\-_·：:]*(\d+)[\s)）\]】}》」』。.·…!！?？、,，]*$/);
  if (!single) return null;
  const prefix = serialPrefixOf(single[1]);
  const number = Number(single[2]);
  if (!prefix || !Number.isFinite(number)) return null;
  return { prefix, number };
}

// 开启「连载只看最新」后，同一前缀的作品只保留章节号最大的一个
function collapseSerialWorks(works) {
  if (!state.serialLatestOnly || !Array.isArray(works)) return works;
  const entries = works.map((work) => ({ work, info: serialGroupInfo(work.title) }));
  const latest = new Map();
  entries.forEach((entry) => {
    if (!entry.info) return;
    const current = latest.get(entry.info.prefix);
    if (!current || entry.info.number > current.info.number) latest.set(entry.info.prefix, entry);
  });
  return entries.filter((entry) => !entry.info || latest.get(entry.info.prefix) === entry).map((entry) => entry.work);
}

function serialHiddenCount(works) {
  if (!state.serialLatestOnly || !Array.isArray(works)) return 0;
  return works.length - collapseSerialWorks(works).length;
}

function serialFilterButton(works) {
  const hidden = serialHiddenCount(works);
  const suffix = state.serialLatestOnly && hidden ? `（隐藏 ${hidden}）` : "";
  return `<button class="icon-text-button favorite-filter serial-filter ${state.serialLatestOnly ? "is-active" : ""}" data-action="serial-latest" title="连载作品只显示最新章节">${icon("layers", 17)}<span>连载只看最新${suffix}</span></button>`;
}

/**
 * 封面上的角色名。
 *
 * 匹配口径和「扫描完整版 / 自动匹配」那套按角色**不一样**：那边只扫标题，这里还要多扫标签，
 * 两套各自独立 —— 自动匹配那套一个字都没动。
 * 角色表来自 `state.characterIndex`（启动时建一次、角色增删改后重建），所以匹配是同步的。
 *
 * **长名优先**：索引本来就按长名排前（见 `buildCharacterIndex`），所以某条命中名一旦
 * 被前面某条更长的命中名包含，就说明它只是那个长名的一部分 —— 直接丢掉。
 * 典型是库里同时收了「雷电芽衣」和「芽衣」，两个都在标题里命中时只留「雷电芽衣」。
 * 反过来短名单独命中（没碰上任何长名）时照常显示，不受影响。
 */
function matchedCharacterNames(work) {
  const index = state.characterIndex;
  if (!index.length) return [];
  const haystack = `${work.title || ""} ${String(work.tags || "").replace(/\|/g, " ")}`;
  const hits = [];
  for (const name of index) {
    if (hits.some((kept) => kept.includes(name))) continue;
    if (!hits.includes(name) && haystack.includes(name)) hits.push(name);
  }
  return hits;
}

/** 封面上最多平铺几个角色名，多出来的收成「+N」（完整名单进 title） */
const WORK_CHARACTER_LIMIT = 6;

/**
 * 封面上的角色名条：平时和「标为已读」同一组、悬停才淡入；工具栏开关打开后常显（靠 CSS 上的 body 类）。
 * 整条 `pointer-events: none` —— 它压在封面上，不能把「点封面打开作品」挡掉。
 */
function workCharacterNames(work) {
  const names = matchedCharacterNames(work);
  if (!names.length) return "";
  const rest = names.length - WORK_CHARACTER_LIMIT;
  // 超出上限的名字**照样画出来**、只是挂 `is-extra`（CSS 默认藏着）—— 这样点「+N」
  // 只要给这一条切个类就能展开全部，不用整页重绘、也不会丢滚动位置（v1.2.40）。
  const chips = names
    .map((name, index) =>
      index >= WORK_CHARACTER_LIMIT
        ? `<span class="is-extra">${escapeHtml(name)}</span>`
        : `<span>${escapeHtml(name)}</span>`
    )
    .join("");
  const more = rest > 0
    ? `<span class="work-characters-more" data-action="expand-characters" title="还有 ${rest} 个角色名没显示，点一下展开">+${rest}</span>`
    : "";
  return `<div class="work-characters" title="${escapeHtml(names.join("、"))}">${chips}${more}</div>`;
}

/**
 * 工具栏上的「显示角色名」开关。作者作品库 / 所有作品 / 收藏夹 / 浏览历史 / 稍后再看 / 待补工作台
 * 都指向同一个 `state.showCharacterNames`，点哪个都一起变 —— 所以模板抽成一份，
 * 免得以后新加列表页时漏掉一处、或者几处各写一份改一处漏一处。
 */
function characterNameToggle() {
  return `<button class="icon-text-button favorite-filter character-name-filter ${state.showCharacterNames ? "is-active" : ""}" data-action="toggle-character-names" title="在作品封面上常显匹配到的角色名（按标题和标签匹配）">${icon("user", 17)}<span>显示角色名</span></button>`;
}

/**
 * 封面第一排的徽标（状态 / 收藏 / 带图版）——作者作品库、系列作品、所有作品三处共用，
 * 免得以后改一个地方漏掉另外两个。
 */
function workBadges(work) {
  return `<div class="work-badges">
          <span class="status-badge ${work.purchasedPath ? "owned" : "unowned"}" title="${work.purchasedPath ? "完整版已绑定" : "预览版"}">${icon(work.purchasedPath ? "check" : "x", 17)}</span>
          <button class="favorite-badge ${work.favorite ? "is-favorite" : ""}" title="${work.favorite ? "已在收藏夹里，点击调整" : "加入收藏夹"}" data-action="pick-collection" data-work-id="${work.id}">${icon("heart", 17)}</button>
          <button class="favorite-badge images-badge ${work.hasImages ? "is-images" : ""}" title="${work.hasImages ? "已设为带图版，点击取消" : "未设为带图版，点击设置"}${work.imageCount ? ` · 共 ${work.imageCount} 张配图` : ""}" data-action="toggle-has-images" data-work-id="${work.id}">${icon("image", 17)}${work.imageCount ? `<span class="badge-count">${work.imageCount}</span>` : ""}</button>
        </div>`;
}

const READ_STATE_LABELS = ["未读", "在读", "已读"];

function readStateLabel(readState) {
  return READ_STATE_LABELS[Number(readState) || 0] || "未读";
}

/**
 * 阅读状态（v1.2.0）：0 未读 / 1 在读 / 2 已读。
 * 打开作品会自动推进到「在读」，只有「已读」是手动点的 —— 所以这里做成按钮，点一下循环切换。
 */
function workReadDot(work) {
  const readState = Number(work.readState) || 0;
  return `<button class="read-dot read-${readState}" title="阅读状态：${readStateLabel(readState)}（点击切换）" data-action="cycle-read-state" data-work-id="${work.id}"><span>${readStateLabel(readState)}</span></button>`;
}

/**
 * 封面左下角的一键「标为已读」（v1.2.9）。
 *
 * 为什么不是复用 `.read-dot`：那个是三档循环，从「已读」点一下会跳回「未读」——
 * 想「标完接着标下一篇」的人不敢按。这个只做一件事：没读过 → 已读，已读 → 未读。
 * 平时压在封面上会挡画面，所以只在**悬停**和**已读**两种状态露出来。
 */
function workReadToggle(work) {
  const read = Number(work.readState || 0) === 2;
  return `<button class="read-toggle ${read ? "is-read" : ""}" title="${read ? "标为未读" : "标为已读"}" data-action="toggle-read" data-work-id="${work.id}">${icon("check", 15)}<span>${read ? "已读" : "标为已读"}</span></button>`;
}

/**
 * 封面左下角的「稍后再看」书签，位置就压在「标为已读」上面（v1.2.20）。
 *
 * 和「标为已读」是同一组悬停按钮：平时跟着它一起藏起来，免得封面被按钮占满；
 * 但**已经在清单里的**那一篇会常显（`is-added`），否则用户看不出哪些已经收过了。
 * 图标用实心版区分状态 —— 空心＝还没加，实心＝已加。
 */
function workWatchLaterButton(work) {
  const added = state.watchLaterIds.has(work.id);
  return `<button class="watch-later-toggle ${added ? "is-added" : ""}" title="${added ? "移出稍后再看" : "加入稍后再看"}" data-action="toggle-watch-later" data-work-id="${work.id}">${icon(added ? "bookmarkFilled" : "bookmark", 14)}<span>${added ? "已在稍后再看" : "稍后再看"}</span></button>`;
}

/** 标签最多显示 3 个，其余收成「+N」——完整标签在详情弹窗里看（卡片以前被这一整行撑得很臃肿）。 */
function workTags(work) {
  const tags = String(work.tags || "").split("|").map((tag) => tag.trim()).filter(Boolean);
  if (!tags.length) return "";
  const shown = tags.slice(0, 3);
  const rest = tags.length - shown.length;
  return `<div class="work-tags">${shown.map((tag) => `<span>${icon("tag", 12)}${escapeHtml(tag)}</span>`).join("")}${rest > 0 ? `<span class="work-tags-more" title="${escapeHtml(tags.slice(3).join("、"))}">+${rest}</span>` : ""}</div>`;
}

/** 收藏灰卡上的标签。后端直接给数组 —— 标签自己可能带 `|`，不能当分隔符切。 */
function bookmarkTags(tags) {
  const list = Array.isArray(tags) ? tags.map((tag) => String(tag).trim()).filter(Boolean) : [];
  if (!list.length) return "";
  const shown = list.slice(0, 3);
  const rest = list.length - shown.length;
  return `<div class="work-tags">${shown.map((tag) => `<span>${icon("tag", 12)}${escapeHtml(tag)}</span>`).join("")}${rest > 0 ? `<span class="work-tags-more" title="${escapeHtml(list.slice(3).join("、"))}">+${rest}</span>` : ""}</div>`;
}

/**
 * 已读筛选（v1.2.0）：`all` / `unread` / `reading`。
 * 「reading（在读）」这一档其实就是「继续读」清单 —— 打开过但还没读完的书。
 *
 * v1.2.8 不再带 `unrated`（未评分）：搬进「高级筛选」面板后它和「评分」行的
 * 「未评分」是同一个判断（`rating === 0`），一个面板里放两个一模一样的按钮太蠢，
 * 所以只留评分行那一个 —— 用户要的「未评分可筛」照样在面板里。
 */
function matchesReadFilter(work) {
  // 多选（v1.2.40）：命中任意一档就算过；一个都没选 = 不限
  if (!state.readFilter.length) return true;
  const readState = Number(work.readState) || 0;
  return state.readFilter.some((value) => READ_STATE_BY_FILTER[value] === readState);
}

/**
 * 阅读状态档位。v1.2.8 起从工具栏并进「高级筛选」面板 ——
 * 工具栏那排按钮和「仅看收藏」、版本状态挤在一起，横着排到窗口外，
 * 而且它们本来就是「筛」，和面板里那几档是一类东西。
 *
 * v1.2.9 补回「已读」：卡片上有了「标为已读」的一键按钮，标完却筛不出
 * 已读的作品，这一档就成了半截功能（原来只给 未读 / 在读，是漏的）。
 */
const READ_FILTERS = [["all", "不限"], ["unread", "未读"], ["reading", "在读"], ["read", "已读"]];

/** 阅读状态档位 → works.read_state 的值（多选匹配与模板计数共用这一份，别各写一遍） */
const READ_STATE_BY_FILTER = { unread: 0, reading: 1, read: 2 };

/**
 * 档位值列表的**兼容层**（v1.2.40）：阅读状态 / 评分 / 字数从「单个字符串」改成了「多选数组」，
 * 而库里已经存下来的筛选模板里是老的单个字符串（`"all"` = 不限）。
 * 三处读模板的地方（套用 / 摘要 / 计数）都走 `filterTemplatePayload()`，在那儿翻译一次就够。
 */
function normalizeFilterList(value) {
  if (Array.isArray(value)) return value.filter((item) => item && item !== "all");
  if (typeof value === "string" && value && value !== "all") return [value];
  return [];
}

/**
 * 多选档位的点击语义：点「不限」＝清空；点具体档位＝加入 / 移出（不清掉别人）。
 * 总是返回**新数组** —— 默认值里那几份 `[]` 是共享常量，原地改会污染它们。
 */
function toggleFilterValue(list, value) {
  if (!value || value === "all") return [];
  return list.includes(value) ? list.filter((item) => item !== value) : [...list, value];
}

/** 字数档位匹配（v1.2.40 从 matchesAdvancedFilters 里抽出来，模板计数那段也用它） */
function wordsMatchRange(value, words) {
  if (value === "lt5k") return words < 5000;
  if (value === "5k-2w") return words >= 5000 && words < 20000;
  if (value === "2w-8w") return words >= 20000 && words < 80000;
  if (value === "gte8w") return words >= 80000;
  return true;
}

/**
 * 图片张数档位匹配（v1.3.60）。和字数不同：张数 0 是**真值**（纯文字作品），
 * 属于最小的「5 张以下」，不像字数 0 那样被判成「算不出来」而全档不收。
 */
function imageCountMatch(value, count) {
  if (value === "lt5") return count < 5;
  if (value === "gte5") return count >= 5;
  if (value === "gte15") return count >= 15;
  if (value === "gte25") return count >= 25;
  if (value === "gte35") return count >= 35;
  return true;
}

/**
 * 可多选的档位行（v1.2.40）。和单选的 `filterPanelRow` 只差两件事：
 * 「不限」那一档改成「一个都没选」时点亮；点任意档位＝加入 / 移出，不清别人。
 */
function filterPanelRowMulti(label, items, activeList, action, attribute) {
  const active = new Set(normalizeFilterList(activeList));
  const buttons = items
    .map(([value, text]) => {
      const on = value === "all" ? active.size === 0 : active.has(value);
      return `<button class="filter-button ${on ? "is-active" : ""}" data-action="${action}" ${attribute}="${value}">${text}</button>`;
    })
    .join("");
  return `<div class="filter-panel-row"><span class="filter-panel-label">${label}</span><div class="filter-group">${buttons}</div></div>`;
}

/** 排序下拉（三处共用）：作者库 / 所有作品 / 收藏夹各用各的排序状态字段 */
/**
 * 搜索范围下拉。v1.2.7 起除了「标题」「标签」，中间插了两种更宽的：
 * 「标题 + 简介」和「标题 + 简介 + 标签」—— 库里的简介是整篇正文摘要，
 * 想按设定/情节找作品的时候比只搜标题有用得多。
 */
function searchFieldSelect(current) {
  const options = [["title", "标题"], ["title_synopsis", "标题 + 简介"], ["title_synopsis_tags", "标题 + 简介 + 标签"], ["series", "系列"], ["tags", "标签"], ["body", "正文内容"]];
  return `<select class="sort-select search-mode-select" id="search-field" aria-label="搜索范围">${options.map(([value, label]) => `<option value="${value}" ${current === value ? "selected" : ""}>${label}</option>`).join("")}</select>`;
}

/** 搜索框的提示语跟着搜索范围走 */
function searchPlaceholder() {
  if (state.searchField === "tags") return "搜索标签";
  if (state.searchField === "series") return "搜索系列名";
  if (state.searchField === "title_synopsis") return "搜索标题或简介";
  if (state.searchField === "title_synopsis_tags") return "搜索标题、简介或标签";
  // 正文这一档要扫盘，不能边打边搜 —— 提示里说清楚要按回车；
  // 空格分隔多个词 = 正文要同时包含（v1.3.33），也一并提示
  if (state.searchField === "body") return "搜索正文，按回车；多个词用空格隔开 = 同时包含";
  return "搜索作品名称";
}

/* ==================== 高级筛选面板（v1.2.7） ==================== */

/** 评分档位与字数档位：面板上「一行单选按钮」，选中的值直接存在 state 里 */
// v1.2.70 用户要求：改成 1~5 星**精确匹配**（原来那几档是"及以上"，互相重叠）。
// 多选＝命中任意一档，跟别的行一个规矩；「未评分」保留。
const RATING_FILTERS = [["all", "不限"], ["none", "未评分"], ["1", "1 星"], ["2", "2 星"], ["3", "3 星"], ["4", "4 星"], ["5", "5 星"]];
const WORDS_FILTERS = [["all", "不限"], ["lt5k", "5 千字以下"], ["5k-2w", "5 千 ~ 2 万字"], ["2w-8w", "2 万 ~ 8 万字"], ["gte8w", "8 万字以上"]];
/**
 * 图片张数档位（v1.3.60）。
 *
 * 「5 张以下」与「5 张以上」按**互补**切开：5 张本身只算「5 张以上」。
 * 用户提的是「5以下 / 5以上」，若按字面理解（≤5 与 ≥5）会让 5 同时落进两档，
 * 单选时看着像漏、多选时又说不清，所以这里取 <5 与 ≥5，正好铺满不留缝。
 */
const IMAGE_COUNT_FILTERS = [["all", "不限"], ["lt5", "5 张以下"], ["gte5", "5 张以上"], ["gte15", "15 张以上"], ["gte25", "25 张以上"], ["gte35", "35 张以上"]];
/**
 * 版本状态与配图档位（v1.2.13 进面板）。
 * 版本这份**工具栏那排按钮读的是同一份** —— 一处定义、两处显示，加档位只改这里。
 */
const STATUS_FILTERS = [["all", "全部"], ["purchased", "完整版"], ["unpurchased", "预览版"]];
const IMAGES_FILTERS = [["all", "不限"], ["has", "有图"], ["none", "无图"]];

/**
 * 生效中的高级条件数 —— 挂在「高级筛选」按钮上，一眼看出列表是不是正在被筛。
 * 面板里每一行都要算进来，漏一行这个数就少报。
 */
function activeFilterCount() {
  return [
    state.readFilter.length > 0,
    state.status !== "all",
    state.imagesFilter !== "all",
    state.ratingFilter.length > 0,
    state.wordsFilter.length > 0,
    state.imageCountFilter.length > 0,
    state.collectionFilter !== 0,
  ].filter(Boolean).length;
}

function filterButton() {
  const count = activeFilterCount();
  return `<button class="icon-text-button filter-panel-button ${count ? "is-active" : ""} ${state.filterPanelOpen ? "is-open" : ""}" data-action="toggle-filter-panel">${icon("filter", 17)}<span>高级筛选</span>${count ? `<em class="filter-count">${count}</em>` : ""}</button>`;
}

/** 面板里的一行：标签 + 一排单选按钮 */
function filterPanelRow(label, items, active, action, attribute) {
  return `<div class="filter-panel-row"><span class="filter-panel-label">${label}</span><div class="filter-group">${items.map(([value, text]) => `<button class="filter-button ${String(active) === String(value) ? "is-active" : ""}" data-action="${action}" ${attribute}="${value}">${text}</button>`).join("")}</div></div>`;
}

/**
 * 高级筛选面板：已读 / 评分 / 字数 / 收藏夹。
 *
 * 面板是**内联展开**（不是弹窗）—— 点一下重画列表时 `filterPanelOpen` 还是 true，
 * 面板跟着一起重画但不会关掉；做成弹窗就得再写一套 refreshPickerDom 式的就地更新。
 */
function filterPanel() {
  if (!state.filterPanelOpen) return "";
  // 收藏夹那一行「不限 / 任意收藏」之后才是具体夹子。
  // 「任意收藏」用 -1 表示 —— 收藏夹主键都是正数，撞不上。
  const collections = [["0", "不限"], ["-1", "任意收藏"]].concat(state.collections.map((item) => [String(item.id), item.name]));
  // 字数还没全算完时说明一句：不解释的话，用户会以为「按字数筛」漏掉了作品
  const wordsPending = state.wordCountPending > 0
    ? `<p class="filter-panel-note">正在后台统计字数，还有 <strong>${state.wordCountPending}</strong> 篇没算完 —— 没算完的暂时进不了字数档。</p>`
    : "";
  return `<div class="filter-panel">
    ${filterPanelRowMulti("阅读状态", READ_FILTERS, state.readFilter, "read-filter", "data-read-filter")}
    ${filterPanelRow("版本", STATUS_FILTERS, state.status, "status", "data-status")}
    ${filterPanelRow("配图", IMAGES_FILTERS, state.imagesFilter, "images-filter", "data-images-filter")}
    ${filterPanelRowMulti("图片数", IMAGE_COUNT_FILTERS, state.imageCountFilter, "image-count-filter", "data-image-count-filter")}
    ${filterPanelRowMulti("评分", RATING_FILTERS, state.ratingFilter, "rating-filter", "data-rating-filter")}
    ${filterPanelRowMulti("字数", WORDS_FILTERS, state.wordsFilter, "words-filter", "data-words-filter")}
    ${filterPanelRow("收藏夹", collections, state.collectionFilter, "collection-filter", "data-collection-filter")}
    ${wordsPending}
    <div class="filter-panel-foot"><button class="quiet-button" data-action="clear-filters">清空筛选</button><button class="quiet-button" data-action="save-filter-view">${icon("star", 15)}存为筛选模板</button>${filterTemplateChips()}<span>这些条件都在本机筛，不会重新读文件。</span></div>
  </div>`;
}

/**
 * 面板里直接列出已存的筛选模板（v1.2.13）。
 *
 * 点一下就等于在「筛选模板」页点那一下 —— 复用 `open-filter-view`，不另造一套应用逻辑。
 * 一个都没存过时整块不出现，别让面板尾巴上挂一行空标签。
 */
function filterTemplateChips() {
  if (!state.filterViews.length) return "";
  const chips = state.filterViews
    .map((view) => `<button class="filter-template-chip" data-action="open-filter-view" data-view-id="${view.id}" title="套用这套条件：${escapeHtml(filterViewSummary(view))}">${icon("star", 12)}<span>${escapeHtml(view.name)}</span></button>`)
    .join("");
  return `<div class="filter-template-list"><span class="filter-template-label">已存模板</span>${chips}</div>`;
}

/* ============================== 筛选模板（v1.2.9） ============================== */

/**
 * 一个筛选模板里存哪些字段。**只存条件，不存结果** ——
 * 所以「未读」这类条件会随着阅读自然变少，跟收藏夹（手动往里放作品）完全不同。
 *
 * 前端加一档筛选项时记得往这儿补字段，否则新条件存不进模板：
 * 漏掉的字段会退回默认值，表现是「打开模板后条件少了一个」。
 */
const FILTER_VIEW_FIELDS = [
  ["readFilter", []],
  ["ratingFilter", []],
  ["wordsFilter", []],
  ["imageCountFilter", []],
  ["collectionFilter", 0],
  ["allWorksQuery", ""],
  ["searchField", "title"],
  ["status", "all"],
  ["imagesFilter", "all"],
  ["allWorksFavoritesOnly", false],
  ["sort", "date_desc"],
];

/**
 * 屏幕上现在是不是「某个作品列表页」，是哪一页。
 *
 * 判据必须跟 `render()` 的分发**保持一致**（`activeAuthor` 优先，`activeCollection`
 * 还得配上 `homeView === "collections"`）。光看 `state.activeCollection` 会被残留状态骗到
 * —— `go-filter-views` 这类切换不负责清它，去过收藏夹再切走，它就一直挂着；
 * 那种时候按它去存取字段名，就是「在别的页上读收藏夹的条件」。
 */
function currentWorksListPage() {
  if (state.activeAuthor) return "author";
  if (state.homeView === "collections" && state.activeCollection) return "collection";
  if (state.homeView === "allWorks") return "allWorks";
  // 模板页 / 作者库首页 / 历史 / 待补 / 正文搜索 / 帮助：这些页上没有筛选面板
  return null;
}

/**
 * 同一套条件在三个列表页上的「字段名对照」（模板字段 → 本页字段）。
 *
 * 模板按「所有作品」那套字段存（`allWorksQuery` / `allWorksFavoritesOnly` / `sort`），
 * 可筛选面板在**作者作品库**和**收藏夹**里也会出现 —— 那两页的搜索词、仅看收藏、排序
 * 各自另有字段（历史上就是分开存的状态）。所以在这两页上**存模板要按本页字段读、
 * 套模板要往本页字段写**；不走这张表就是「条件看着存下来了、列表一动不动」，
 * 或者更糟：就地套用却把人甩到「所有作品」去。
 */
function filterFieldSlots() {
  const page = currentWorksListPage();
  if (page === "author") {
    return { allWorksQuery: "workQuery", allWorksFavoritesOnly: "authorFavoritesOnly" };
  }
  if (page === "collection") {
    // 收藏夹没有「仅看收藏」开关（列出来的本来就都在夹子里），那一档不映射
    return { allWorksQuery: "collectionQuery", sort: "collectionSort" };
  }
  // 所有作品（以及从模板页套用后落到所有作品）的排序读自己那份，别写到作者库的 sort 上
  return { sort: "allWorksSort" };
}

/** 当前这套筛选条件序列化成 JSON */
function currentFilterPayload() {
  const payload = {};
  const slots = filterFieldSlots();
  FILTER_VIEW_FIELDS.forEach(([key, fallback]) => {
    // 本页另有字段的，读本页那份 —— 否则在作者库里存模板会把「所有作品」的搜索词存进去
    const slot = slots[key] || key;
    payload[key] = state[slot] === undefined ? fallback : state[slot];
  });
  return JSON.stringify(payload);
}

function parseFilterPayload(raw) {
  try {
    const value = JSON.parse(raw || "{}");
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

/**
 * 读一份存下来的模板条件，**带版本兼容**。
 *
 * v1.2.9 存的是布尔 `allWorksImagesOnly`（仅看带图版），v1.2.13 换成了三档的
 * `imagesFilter`。老模板里那个 `true` 得翻译过来，否则打开旧模板会**静悄悄地少一个条件**
 * —— 这类错不报错，只表现为「结果比当初多出一堆」，最难发现。
 * 三处读模板的地方（套用 / 摘要 / 计数）都走它，别各自 parseFilterPayload。
 */
function filterTemplatePayload(view) {
  const payload = parseFilterPayload(view.payload);
  if (payload.imagesFilter === undefined && payload.allWorksImagesOnly) payload.imagesFilter = "has";
  // v1.2.40：阅读状态 / 评分 / 字数 从「单个字符串」改成了「多选数组」。老模板里存的是单值
  // （`"all"` = 不限），在这儿统一翻成数组 —— 三处读模板的地方（套用 / 摘要 / 计数）都走
  // 这个函数，所以只要在这里翻译一次，别处不用各自写兼容。
  payload.readFilter = normalizeFilterList(payload.readFilter);
  payload.ratingFilter = normalizeFilterList(payload.ratingFilter);
  payload.wordsFilter = normalizeFilterList(payload.wordsFilter);
  // v1.3.60 新增的「图片数」：老模板里没有这个字段，`undefined` 一律翻成空数组（＝不限），
  // 否则下面各处 `.length` / `.some` 会直接抛错。
  payload.imageCountFilter = normalizeFilterList(payload.imageCountFilter);
  return payload;
}

/**
 * 套用模板 —— 面板里的 chip 和模板页那排「套用」按钮共用这一处。
 *
 * **在哪个页面上点的、条件就落在哪个页面上。** 面板在作者作品库和收藏夹里也有，
 * 在那儿点一下却被甩到「所有作品」就是丢上下文：刚才在看的这批作品没了，
 * 还得自己走回去。只有从「筛选模板」页点的才需要换页 —— 那一页本身不显示作品。
 *
 * 字段要按当前这页翻译过去（见 `filterFieldSlots()`）：模板存的是一套字段名，
 * 三个列表页却各有一套自己的搜索词 / 收藏开关 / 排序。
 */
async function applyFilterView(view) {
  const payload = filterTemplatePayload(view);
  const page = currentWorksListPage();
  const slots = filterFieldSlots();
  FILTER_VIEW_FIELDS.forEach(([key, fallback]) => {
    const value = payload[key] === undefined ? fallback : payload[key];
    state[slots[key] || key] = value;
  });
  if (page === "author") {
    // 就地重查这位作者。系列视图没地方放这套条件（它自己的工具栏上没有筛选面板），
    // 所以顺手退回作品列表 —— 那才是本页该有的样子。
    state.seriesView = null;
    state.seriesItems = [];
    await refreshWorks();
  } else if (page === "collection") {
    await refreshCollectionWorks();
  } else {
    // 「所有作品」页就地刷新；从「筛选模板」页点进来的才需要换页
    state.authorReturnTo = null;
    state.activeAuthor = null;
    state.activeCollection = null;
    state.seriesView = null;
    state.seriesItems = [];
    state.homeView = "allWorks";
    await refreshAllWorks();
  }
  render();
  toast(`已套用模板「${view.name}」`, "success");
}

/** 模板列表 / 面板 chip 上那句「条件摘要」—— 没条件就说没条件，别给一行空白 */
function filterViewSummary(view) {
  const payload = filterTemplatePayload(view);
  const parts = [];
  const readLabels = { unread: "未读", reading: "在读", read: "已读" };
  // 多选（v1.2.40）：一份条件里可能有好几档，全都要列出来
  payload.readFilter.forEach((value) => parts.push(readLabels[value] || value));
  payload.ratingFilter.forEach((value) => {
    const found = RATING_FILTERS.find(([item]) => item === value);
    if (found) parts.push(found[1]);
  });
  payload.wordsFilter.forEach((value) => {
    const found = WORDS_FILTERS.find(([item]) => item === value);
    if (found) parts.push(found[1]);
  });
  // 图片数这几档是重叠的：同时勾了「5 张以上」和「35 张以上」其实只剩 35 以上，
  // 全列出来只会让人以为条件更多，所以只报那个最大的门槛。
  if (payload.imageCountFilter.length) {
    if (payload.imageCountFilter.includes("lt5")) parts.push("5 张以下");
    const thresholds = payload.imageCountFilter
      .filter((value) => value !== "lt5")
      .map((value) => Number(String(value).replace("gte", "")))
      .filter((value) => Number.isFinite(value) && value > 0);
    if (thresholds.length) parts.push(`${Math.max(...thresholds)} 张以上`);
  }
  if (Number(payload.collectionFilter) === -1) {
    parts.push("任意收藏");
  } else if (Number(payload.collectionFilter) > 0) {
    const found = state.collections.find((item) => Number(item.id) === Number(payload.collectionFilter));
    parts.push(found ? `收藏夹「${found.name}」` : "某个收藏夹");
  }
  if (payload.status === "purchased") parts.push("完整版");
  if (payload.status === "unpurchased") parts.push("预览版");
  if (payload.allWorksFavoritesOnly) parts.push("仅看收藏");
  if (payload.imagesFilter === "has") parts.push("有图");
  if (payload.imagesFilter === "none") parts.push("无图");
  if (String(payload.allWorksQuery || "").trim()) parts.push(`搜索「${String(payload.allWorksQuery).trim()}」`);
  return parts.length ? parts.join(" · ") : "没有任何条件（＝全部作品）";
}

/**
 * 模板能命中多少篇。**就地拿 `state.allWorks` 现算** ——
 * 不为每个模板发一次查询：模板数量少则几个、多则几十个，
 * 每个都查库等于进一次页面打几十次 SQL，而所有作品本来就整份拉回来了。
 * 所以这个数只在「所有作品已加载」时准；没加载就先显示 `—`。
 */
function filterViewCount(view) {
  if (!state.allWorks.length) return null;
  const payload = filterTemplatePayload(view);
  const query = String(payload.allWorksQuery || "").trim().toLowerCase();
  return collapseSerialWorks(state.allWorks).filter((work) => {
    if (payload.status === "purchased" && !work.purchasedPath) return false;
    if (payload.status === "unpurchased" && work.purchasedPath) return false;
    if (payload.allWorksFavoritesOnly && !work.favorite) return false;
    if (payload.imagesFilter === "has" && !work.hasImages) return false;
    if (payload.imagesFilter === "none" && work.hasImages) return false;
    if (payload.readFilter.length) {
      const readState = Number(work.readState) || 0;
      if (!payload.readFilter.some((value) => READ_STATE_BY_FILTER[value] === readState)) return false;
    }
    if (payload.ratingFilter.length) {
      const rating = Number(work.rating || 0);
      const hit = payload.ratingFilter.some((value) => (value === "none" ? rating === 0 : rating >= Number(value)));
      if (!hit) return false;
    }
    if (payload.wordsFilter.length) {
      const words = Number(work.wordCount || 0);
      if (words <= 0) return false;
      if (!payload.wordsFilter.some((value) => wordsMatchRange(value, words))) return false;
    }
    if (payload.imageCountFilter.length) {
      const images = Number(work.imageCount || 0);
      if (!payload.imageCountFilter.some((value) => imageCountMatch(value, images))) return false;
    }
    // 收藏夹那档要查库，前端算不了（「任意收藏」也一样：判不出它在哪个夹子里）——
    // 先不扣这一条，所以带收藏夹条件的模板这个数只是**上限**，摘要里会写明是哪个夹子
    if (query && !String(work.title || "").toLowerCase().includes(query)) return false;
    return true;
  }).length;
}

async function refreshFilterViews() {
  state.filterViews = await invoke("list_filter_views");
}

function renderFilterViews() {
  const cards = state.filterViews
    .map((view) => {
      const count = filterViewCount(view);
      return `<article class="filter-view-card" data-view-id="${view.id}">
        <button class="filter-view-open" data-action="open-filter-view" data-view-id="${view.id}" title="套用这个模板的条件">
          <div class="filter-view-copy">
            <h2>${escapeHtml(view.name)}</h2>
            <p>${escapeHtml(filterViewSummary(view))}</p>
            <span class="filter-view-count">${count === null ? "—" : `${count} 篇`}</span>
          </div>
        </button>
        <div class="filter-view-actions">
          <button class="quiet-button" data-action="update-filter-view" data-view-id="${view.id}" title="把这个模板的条件改写成当前这套">更新为当前条件</button>
          <button class="quiet-button" data-action="rename-filter-view" data-view-id="${view.id}">改名</button>
          <button class="quiet-button danger-text" data-action="delete-filter-view" data-view-id="${view.id}">删除</button>
        </div>
      </article>`;
    })
    .join("");
  return renderShell(`
    <section class="topbar work-topbar">
      <div><p class="section-kicker">条件收藏</p><h1>筛选模板</h1></div>
      <div class="topbar-actions"><button class="primary-button" data-action="save-filter-view">${icon("plus", 18)}<span>存为模板</span></button></div>
    </section>
    <section class="library-content">
      <div class="read-only-note">模板存的是<strong>条件</strong>，不是作品 —— 点开就按当初那套条件现算一遍，所以「未读」这类数字会随着阅读自然变少。想把作品真正攒起来，用「我的收藏」里的收藏夹。</div>
      <div class="filter-view-grid">${cards || `<div class="empty-state works-empty"><div class="empty-icon">${icon("star", 26)}</div><h2>还没有筛选模板</h2><p>在任意列表页打开「高级筛选」，把条件调好之后点「存为筛选模板」。</p></div>`}</div>
    </section>`);
}

/* ======================== 正文搜索（v1.2.11） ======================== */

/**
 * 库内正文检索。后端**不建索引**，每次现扫绑定的本地正文
 * （实测整库一百多兆、一千四百个文件约 0.2～0.4 秒），所以：
 * ① 只按回车 / 点按钮触发，绝不能挂在输入事件上；
 * ② 结果整体放在这一页上，不动「所有作品」那个列表 —— 免得顺手把它的瀑布流状态清了。
 *
 * 两段式：先出「标题 / 简介 / 标签」的命中（数据库，毫秒级），正文结果随后补上 ——
 * 这样那零点几秒不是在盯空白屏。
 */
/**
 * 读历史词。localStorage 里的东西一律当不可信处理：手改过、旧版本残留、存成别的类型都可能，
 * 所以逐项转字符串、丢掉空的、超出上限的截掉。
 * 必须是**函数声明**：`state` 初始化时就要调它（声明会提升）。
 */
function loadTextSearchHistory() {
  // 常量引用故意放在 try 外面：写错（比如又把定义挪到 state 后面去了）要当场炸出来，
  // 不能被下面的 catch 当成「localStorage 读不到」静默吃掉 —— 那个 bug 藏起来特别像「历史功能没做」
  const key = TEXT_SEARCH_HISTORY_KEY;
  let stored = null;
  try {
    stored = window.localStorage.getItem(key);
  } catch (error) {
    // 隐私模式 / 存储被禁用：读不到就当没有历史，不能连累启动
    console.log("读不到搜索历史:", error);
    return [];
  }
  let parsed = null;
  try {
    parsed = JSON.parse(stored || "[]");
  } catch (error) {
    // 存储被人手改坏了：当没有，不要连累启动
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed
    .map((item) => String(item == null ? "" : item).trim())
    .filter(Boolean)
    .slice(0, TEXT_SEARCH_HISTORY_LIMIT);
}

function saveTextSearchHistory(list) {
  try {
    window.localStorage.setItem(TEXT_SEARCH_HISTORY_KEY, JSON.stringify(list.slice(0, TEXT_SEARCH_HISTORY_LIMIT)));
  } catch (error) {
    // 隐私模式 / 存储被禁用：存不下历史不该连搜索本身都不能用
    console.log("搜索历史没存下:", error);
  }
}

/** 记一笔：已经有的提到最前（不重复堆同一条），挤掉最旧的 */
function rememberTextSearch(query) {
  const needle = String(query || "").trim();
  if (!needle) return;
  state.textSearchHistory = [needle, ...state.textSearchHistory.filter((item) => item !== needle)].slice(0, TEXT_SEARCH_HISTORY_LIMIT);
  saveTextSearchHistory(state.textSearchHistory);
}

function removeTextSearchHistory(query) {
  state.textSearchHistory = state.textSearchHistory.filter((item) => item !== query);
  saveTextSearchHistory(state.textSearchHistory);
}

function clearTextSearchHistory() {
  state.textSearchHistory = [];
  saveTextSearchHistory(state.textSearchHistory);
}

/**
 * 历史下拉。容器**永远输出**（哪怕没历史）—— 这样「删到一条不剩」时
 * 不用去 DOM 里补一个节点，只在 `refresh` 里换 innerHTML 就够了。
 *
 * 展开与否由 `state.textSearchHistoryOpen` 决定，直接写进 `hidden` 属性：
 * 展开这一下发生在输入框聚焦时，**绝不能走 render**【一 render 焦点和刚打的字全没了】。
 */
function textSearchHistoryPanel() {
  const items = state.textSearchHistory
    .map((query) => `<li><button type="button" class="text-search-history-item" data-action="use-text-search-history" data-query="${escapeHtml(query)}" title="${escapeHtml(query)}">${escapeHtml(query)}</button><button type="button" class="text-search-history-del" data-action="remove-text-search-history" data-query="${escapeHtml(query)}" title="删掉这条" aria-label="删掉这条">${icon("x", 13)}</button></li>`)
    .join("");
  const open = state.textSearchHistoryOpen && Boolean(items);
  return `<div class="text-search-history" id="text-search-history"${open ? "" : " hidden"}>
    ${items ? `<div class="text-search-history-head"><span>最近搜过</span><button type="button" class="link-button" data-action="clear-text-search-history">清空</button></div><ul>${items}</ul>` : ""}
  </div>`;
}

/**
 * 只切 `hidden`，不重画整页 —— 聚焦/失焦那两下用。
 * 删单条、清空走的是 render（那种场合用户视线就在下拉上，不会被抢焦点困扰）。
 */
function syncTextSearchHistoryPanel() {
  const panel = app.querySelector("#text-search-history");
  if (!panel) return;
  panel.hidden = !state.textSearchHistoryOpen || !state.textSearchHistory.length;
}

/**
 * 「正文内容」档的**就地**搜索（v1.3.14）。
 *
 * 原来正文搜索是一个独立页面（v1.2.11）；用户 2026-10-14 要求「没必要单独搞个页面 ——
 * 所有作品那儿就能搜，还能叠那些筛选」。现在改成：在哪个列表页搜，就在哪儿出结果 ——
 * `search_full_text` 扫全库，本函数把「这一页的作品」和「正文命中的作品」取交集，
 * 页面自己的筛选（版本 / 配图 / 评分 / 字数 / 收藏……）照常叠在上面。
 *
 * 返回 null = 当前不在正文结果模式（照常画普通列表）。
 */
function bodySearchContext(query) {
  const needle = String(query || "").trim();
  if (state.searchField !== "body" || !needle || state.textSearchQuery !== needle) return null;
  // 词表优先用后端返回的那份：它已按空白去重，且和每篇的 termCounts 同一个顺序。
  // 老数据 / 假后端没给就照同一规则本地切一份 —— 只影响底部文案，不影响命中判定。
  const backendTerms = state.textSearchMeta && Array.isArray(state.textSearchMeta.terms) ? state.textSearchMeta.terms : [];
  return {
    needle,
    terms: backendTerms.length ? backendTerms : bodySearchTerms(needle),
    running: state.textSearchRunning,
    meta: state.textSearchMeta,
    hitMap: new Map((state.textSearchHits || []).map((hit) => [Number(hit.workId), hit])),
    hitCount: (state.textSearchHits || []).length,
  };
}

/// 正文搜索词按空白拆开（v1.3.33）：多个词 = 正文要**同时包含**全部词。
/// 后端已按这个口径判定，这里只负责把话说明白（"同时包含「A」「B」"）。
function bodySearchTerms(needle) {
  return String(needle || "").trim().split(/\s+/).filter(Boolean);
}

/// 正文结果上方那一段：扫描中给进度提示，扫完给命中统计（含「当前筛选下 N 篇」）
function bodySearchHeader(ctx, shownCount) {
  if (!ctx) return "";
  if (ctx.running) return `<div class="text-search-progress">${icon("sync", 18)}<span>正在扫全库正文…（读本地文件，不联网）</span></div>`;
  if (!ctx.meta) return "";
  const terms = bodySearchTerms(ctx.needle);
  const notes = [];
  if (terms.length > 1) notes.push(`要同时包含：${terms.map((term) => `「${term}」`).join("")}`);
  // v1.3.34：后端不再截断 200 篇，命中多少都全返回（分批渲染在这页做）。
  // 这句留着只当兜底 —— 万一以后又给后端加回上限，这里还能如实说明，不至于让人以为没命中。
  if (ctx.meta.missingCount) notes.push(`${ctx.meta.missingCount} 篇没有可读的正文（没绑阅读版、或者文件不在原处），已跳过`);
  if (terms.some((term) => synonymGroupOf(term))) notes.push("同义词已启用：命中数已合并同义词");
  const filteredNote = ctx.hitCount && shownCount !== ctx.hitCount ? `（当前筛选下 ${shownCount} 篇）` : "";
  return `<div class="text-search-heading"><h2>正文里命中 <em>${ctx.hitCount}</em> 篇${filteredNote}</h2><span class="text-search-stats">扫过 ${ctx.meta.scannedCount} 篇正文 · 用时 ${ctx.meta.elapsedMs} 毫秒</span></div>${notes.length ? `<div class="read-only-note">${notes.map((note) => escapeHtml(note)).join("　")}</div>` : ""}`;
}

/// 正文结果为空时的提示（扫描中 / 出错时不出，交给格子的默认空态或干脆留白）
function bodySearchEmpty(ctx, shownCount) {
  if (!ctx || shownCount || ctx.running || !ctx.meta) return "";
  const terms = bodySearchTerms(ctx.needle);
  if (!ctx.hitCount) {
    // 多词搜不到时最容易误以为是"没搜到" —— 其实可能是"没同时出现在一篇里"，把话说清楚
    if (terms.length > 1) {
      return `<div class="empty-state works-empty"><h2>没有一篇正文同时包含 ${terms.map((term) => `「${escapeHtml(term)}」`).join("")}</h2><p>空格表示「同时包含」；想找只提到其中一个词的作品，就单独搜那一个词。</p></div>`;
    }
    return `<div class="empty-state works-empty"><h2>正文里没搜到「${escapeHtml(ctx.needle)}」</h2><p>换个词试试；如果是想找某个设定，把范围调成「标题 + 简介」可能更合适。</p></div>`;
  }
  return `<div class="empty-state works-empty"><h2>正文命中 ${ctx.hitCount} 篇，但当前筛选下没有</h2><p>把筛选放宽一点再看看。</p></div>`;
}

/// 卡片上挂的命中片段（不在正文结果模式、或这篇没命中时返回空串）
function bodySearchSnippet(ctx, workId) {
  if (!ctx) return "";
  const hit = ctx.hitMap.get(Number(workId));
  return hit ? textHitSnippets(hit, ctx.terms) : "";
}

/**
 * 正文命中的片段：命中处前后各截一段，中间那几个字高亮。
 * 多词时底部把**每个词各命中多少处**一并写清楚（v1.3.35）——
 * 顺序照后端给的词表；计数对不上（老数据 / 假后端没给）就只报总数，不硬凑。
 */
/// 这个词当前是否落在启用的同义词组里（只影响界面上的「含同义词」标注，不参与命中判定）
function synonymGroupOf(term) {
  if (!state.synonyms.enabled) return null;
  const key = String(term).toLowerCase();
  return (state.synonyms.groups || []).find((group) => group.some((item) => String(item).toLowerCase() === key)) || null;
}

function textHitSnippets(hit, terms = []) {
  const rows = (hit.snippets || [])
    .map((snippet) => `<p class="text-snippet">${snippet.before ? `<span>…${escapeHtml(snippet.before)}</span>` : ""}<mark>${escapeHtml(snippet.hit)}</mark>${snippet.after ? `<span>${escapeHtml(snippet.after)}…</span>` : ""}</p>`)
    .join("");
  const counts = Array.isArray(hit.termCounts) ? hit.termCounts : [];
  const merged = terms.map((term) => Boolean(synonymGroupOf(term)));
  const detail = counts.length === terms.length && (terms.length > 1 || merged.some(Boolean))
    ? ` · ${terms.map((term, index) => `「${escapeHtml(term)}」${counts[index]} 处${merged[index] ? "（含同义词）" : ""}`).join("、")}`
    : "";
  return `<div class="text-hit-snippets">${rows}<span class="text-hit-count">正文里命中 ${hit.hitCount} 处${detail}</span></div>`;
}

/**
 * 同义词（v1.3.39）：给「正文内容」这一档搜索用的等价词组。
 * 词库存在后端 app_settings 里、随库备份走；这里只负责读、画面板、即时保存。
 * 命中判定与合并计数都在后端，前端要认的只有「terms 是显示词」这一条。
 */
const SYNONYM_RENDER_LIMIT = 50;
let synonymSaveChain = Promise.resolve();

async function refreshSynonyms() {
  try {
    const value = await invoke("get_synonyms");
    state.synonyms = {
      enabled: Boolean(value?.enabled),
      groups: Array.isArray(value?.groups)
        ? value.groups.map((group) => (Array.isArray(group) ? group.map(String) : [])).filter((group) => group.length)
        : [],
    };
  } catch (error) {
    console.log("同义词读取失败:", error);
    state.synonyms = { enabled: false, groups: [] };
  }
}

/// 工具栏上的同义词入口：按钮打开面板，右边那颗小开关不打开面板也能直接开关
function synonymControl() {
  const count = (state.synonyms.groups || []).length;
  const on = Boolean(state.synonyms.enabled);
  return `<div class="synonym-control ${on ? "is-on" : ""}"><button class="icon-text-button synonym-button" data-action="open-synonyms" title="设置正文搜索的同义词${count ? `（${count} 组）` : ""}">${icon("tag", 17)}<span>同义词${count ? ` · ${count}` : ""}</span></button><label class="synonym-mini-switch" title="${on ? "同义词已启用" : "同义词未启用"}"><input id="synonyms-quick-toggle" type="checkbox" role="switch" aria-label="启用同义词" ${on ? "checked" : ""}><span class="synonym-mini-track" aria-hidden="true"></span></label></div>`;
}

async function openSynonymsPanel() {
  await refreshSynonyms();
  state.synonymDraft = (state.synonyms.groups || []).map((group) => group.slice());
  state.synonymsSearchStale = false;
  showModal(modal("同义词", synonymsPanelBody(), `<span class="synonym-status" id="synonym-status"></span><button class="quiet-button" data-action="close-modal">关闭</button>`, "is-roomy"));
  bindSynonymPanel();
}

function synonymsPanelBody() {
  return `<div class="synonym-panel" id="synonym-panel">
    <label class="synonym-switch" for="synonyms-enabled"><input id="synonyms-enabled" type="checkbox" role="switch" ${state.synonyms.enabled ? "checked" : ""}><span class="synonym-switch-track" aria-hidden="true"></span><span class="synonym-switch-copy"><strong>启用同义词</strong><small>开启后，正文搜索输入组里任何一个词，都按整组算命中；结果里仍只显示你输入的那个词。</small></span></label>
    <div class="synonym-toolbar"><input id="synonym-filter" type="search" placeholder="过滤词条" autocomplete="off"><button class="quiet-button" data-action="synonym-add">${icon("plus", 16)}<span>新增一组</span></button></div>
    <p class="synonym-hint">一组一行，用顿号（、）分隔。同一组的词互相等价；一个词只能属于一组。改动即时保存。</p>
    <div class="synonym-list" id="synonym-list"></div>
    <p class="synonym-limit" id="synonym-limit"></p>
  </div>`;
}

function synonymRowMarkup(group, index) {
  return `<div class="synonym-row" data-synonym-index="${index}"><input class="synonym-input" type="text" value="${escapeHtml(group.join("、"))}" placeholder="例如：爱丽丝、艾莉丝" autocomplete="off" spellcheck="false"><button class="icon-button synonym-remove" type="button" title="删除这一组">${icon("trash", 16)}</button></div>`;
}

function renderSynonymRows(filter = "") {
  const list = document.querySelector("#synonym-list");
  if (!list) return;
  const draft = state.synonymDraft || [];
  const needle = String(filter || "").trim().toLowerCase();
  const matched = [];
  draft.forEach((group, index) => {
    if (!needle || group.join("、").toLowerCase().includes(needle)) matched.push({ group, index });
  });
  const shown = matched.slice(0, SYNONYM_RENDER_LIMIT);
  list.innerHTML = shown.length
    ? shown.map(({ group, index }) => synonymRowMarkup(group, index)).join("")
    : `<p class="synonym-empty">${draft.length ? "没有匹配的词条" : "还没有同义词。点「新增一组」开始。"}</p>`;
  const limit = document.querySelector("#synonym-limit");
  if (limit) limit.textContent = matched.length > shown.length ? `匹配 ${matched.length} 组，只显示前 ${SYNONYM_RENDER_LIMIT} 组；再输入几个字缩小范围。` : "";
  bindSynonymRows();
}

function parseSynonymInput(value) {
  return String(value || "").split(/[、,，;；\s]+/).map((item) => item.trim()).filter(Boolean);
}

function setSynonymStatus(text, kind = "") {
  const status = document.querySelector("#synonym-status");
  if (!status) return;
  status.textContent = text;
  status.className = `synonym-status${kind ? ` is-${kind}` : ""}`;
}

/// 面板里的每一行：输入即写进草稿，离开输入框（change）才落盘，避免每敲一个字发一次命令
function bindSynonymRows() {
  document.querySelectorAll("#synonym-list .synonym-row").forEach((row) => {
    if (row.dataset.bound) return;
    row.dataset.bound = "true";
    const index = Number(row.dataset.synonymIndex);
    const input = row.querySelector(".synonym-input");
    const remove = row.querySelector(".synonym-remove");
    input?.addEventListener("input", () => {
      if (state.synonymDraft[index]) state.synonymDraft[index] = parseSynonymInput(input.value);
    });
    input?.addEventListener("change", () => { commitSynonymRow(index, input); });
    input?.addEventListener("keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); input.blur(); } });
    // 删除按钮按下时别抢焦点：一抢就先触发 change 保存，删除和保存会互相覆盖
    remove?.addEventListener("mousedown", (event) => event.preventDefault());
    remove?.addEventListener("click", async () => {
      if (!state.synonymDraft[index]) return;
      state.synonymDraft.splice(index, 1);
      renderSynonymRows(document.querySelector("#synonym-filter")?.value || "");
      await persistSynonyms();
    });
  });
}

async function commitSynonymRow(index, input) {
  if (!state.synonymDraft[index]) return;
  const terms = parseSynonymInput(input.value);
  state.synonymDraft[index] = terms;
  if (!terms.length) {
    // 清空整行 = 删掉这一组
    state.synonymDraft.splice(index, 1);
    renderSynonymRows(document.querySelector("#synonym-filter")?.value || "");
    await persistSynonyms();
    return;
  }
  if (terms.length === 1) {
    setSynonymStatus(`「${terms[0]}」还缺同义词：一组至少两个词，补一个再离开输入框`, "warn");
    return;
  }
  await persistSynonyms();
}

function addSynonymRow() {
  if (!Array.isArray(state.synonymDraft)) state.synonymDraft = [];
  // 加在最上面：组数超过渲染上限时，新加的空行也一定看得见
  state.synonymDraft.unshift([]);
  const filter = document.querySelector("#synonym-filter");
  if (filter) filter.value = "";
  renderSynonymRows("");
  document.querySelector("#synonym-list .synonym-input")?.focus();
}

/// 串行保存：连点两下删除 / 一边失焦一边新增时，避免两个请求用不同快照互相覆盖
function persistSynonyms() {
  const run = async () => {
    const panelOpen = Boolean(document.querySelector("#synonym-panel"));
    const enabledInput = document.querySelector("#synonyms-enabled");
    const enabled = enabledInput ? enabledInput.checked : Boolean(state.synonyms.enabled);
    const source = panelOpen ? (state.synonymDraft || []) : (state.synonyms.groups || []);
    const groups = source
      .map((group) => (Array.isArray(group) ? group.map((item) => String(item).trim()).filter(Boolean) : []))
      .filter((group) => group.length >= 2);
    const waiting = source.filter((group) => Array.isArray(group) && group.length === 1).length;
    try {
      const saved = await invoke("save_synonyms", { settings: { enabled, groups } });
      state.synonyms = {
        enabled: Boolean(saved?.enabled),
        groups: Array.isArray(saved?.groups) ? saved.groups.map((group) => group.map(String)) : [],
      };
      state.synonymsSearchStale = true;
      if (panelOpen) setSynonymStatus(waiting ? `已保存；还有 ${waiting} 组只填了一个词，先不生效` : "已保存", "ok");
      return true;
    } catch (error) {
      if (panelOpen) setSynonymStatus(String(error), "error");
      else toast(`同义词没保存：${error}`, "error");
      return false;
    }
  };
  const next = synonymSaveChain.then(run, run);
  synonymSaveChain = next.then(() => undefined, () => undefined);
  return next;
}

function bindSynonymPanel() {
  const filter = document.querySelector("#synonym-filter");
  if (filter && !filter.dataset.bound) {
    filter.dataset.bound = "true";
    filter.addEventListener("input", () => renderSynonymRows(filter.value));
  }
  const enabled = document.querySelector("#synonyms-enabled");
  if (enabled && !enabled.dataset.bound) {
    enabled.dataset.bound = "true";
    enabled.addEventListener("change", async () => {
      const previous = state.synonyms.enabled;
      state.synonyms = { ...state.synonyms, enabled: enabled.checked };
      if (!(await persistSynonyms())) {
        state.synonyms = { ...state.synonyms, enabled: previous };
        enabled.checked = previous;
        return;
      }
      // 开关一改就立刻按当前词重算（v1.3.40）：面板开着时列表在背后，同样能看到命中数变化，
      // 不用等关面板。弹窗挂在 body 上，runBodySearchInPlace 里的 render() 不会把它冲掉。
      if (state.searchField === "body" && state.textSearchQuery && state.homeView === "allWorks" && !state.activeAuthor) {
        state.synonymsSearchStale = false;
        setSynonymStatus("已保存，正在按新词库重算…", "ok");
        runBodySearchInPlace(state.textSearchQuery);
      }
    });
  }
  renderSynonymRows(filter?.value || "");
}

/**
 * 正文「就地」搜索：先把当前列表换成「不带搜索词」的版本（筛选照旧），再扫盘。
 * 结果由各列表页自己渲染（见 `bodySearchContext`），不再有独立页面。
 */
async function runBodySearchInPlace(query) {
  if (state.homeView === "collections" && state.activeCollection) {
    state.collectionQuery = query;
    await refreshCollectionWorks();
  } else {
    const allWorksPage = state.homeView === "allWorks" && !state.activeAuthor;
    state[allWorksPage ? "allWorksQuery" : "workQuery"] = query;
    if (allWorksPage) {
      // v1.3.41：全文搜索一律按命中从多到少；清空搜索词回到「加入时间由新到旧」
      state.allWorksSort = String(query || "").trim() ? "hits_desc" : "added_desc";
      await refreshAllWorks();
    } else {
      await refreshWorks();
    }
  }
  await runTextSearch(query);
}

/**
 * 扫一遍本地正文（后端现扫，不联网）。结果记进 state，由列表页结合筛选就地渲染 ——
 * v1.3.14 起没有独立页面；原来「先标题/简介、后正文」的两段式也去掉了。
 */
async function runTextSearch(query) {
  // 只认传进来的词（旧版还会去读独立页面那个输入框，v1.3.14 页面没了）
  const needle = String(query == null ? state.textSearchQuery : query).trim();
  state.textSearchQuery = needle;
  state.textSearchHits = [];
  state.textSearchMeta = null;
  // 真跑了才记一笔，顺手把历史下拉收起来；空词不进历史
  state.textSearchHistoryOpen = false;
  rememberTextSearch(needle);
  if (!needle) {
    state.textSearchRunning = false;
    render();
    return;
  }
  state.textSearchRunning = true;
  render();
  try {
    const result = await invoke("search_full_text", { query: needle, limit: TEXT_SEARCH_HIT_LIMIT });
    if (state.textSearchQuery !== needle) return; // 词已经改了，这批作废
    state.textSearchHits = result.hits || [];
    state.textSearchMeta = result;
  } catch (error) {
    if (state.textSearchQuery !== needle) return;
    state.textSearchHits = [];
    state.textSearchMeta = null;
    toast(`正文搜索失败：${error}`, "error");
  }
  state.textSearchRunning = false;
  render();
}

/**
 * 评分 / 字数两个条件在前端过滤，不走 SQL —— 列表本来就是整份拉回来的
 * （作者作品库、所有作品都没有分页），多筛一遍不额外查库。
 * 收藏夹那条不在这里：它是关系数据，在 SQL 里用 EXISTS 子查询处理。
 */
function matchesAdvancedFilters(work) {
  // 多选（v1.2.40）：命中任意一档即通过；一个都没选 = 不限
  if (state.ratingFilter.length) {
    const rating = Number(work.rating || 0);
    // 精确匹配（v1.2.70）：选「3 星」就只留 3 星的，不再把 4、5 星也算进来
    const hit = state.ratingFilter.some((value) => (value === "none" ? rating === 0 : rating === Number(value)));
    if (!hit) return false;
  }
  if (state.wordsFilter.length) {
    const words = Number(work.wordCount || 0);
    // 字数为 0 表示「读不出字数」（绑的是 EPUB / HTML 阅读版就是这样）。
    // 那是「不知道」，不是「0 个字」，所以任何字数档位都不收它。
    if (words <= 0) return false;
    if (!state.wordsFilter.some((value) => wordsMatchRange(value, words))) return false;
  }
  if (state.imageCountFilter.length) {
    // 图片数没有「不知道」这种状态：没配图就是 0 张，归进最小的那一档。
    const images = Number(work.imageCount || 0);
    if (!state.imageCountFilter.some((value) => imageCountMatch(value, images))) return false;
  }
  return true;
}

/**
 * 排序下拉。`withAdded` 只有散篇页传 true —— 那里多一个「最近添加」档
 * （散篇是"我贴一篇、它下一篇"的流水账，用户 2026-10-14 要求默认按添加时间倒序，
 * 所以散篇页把「最近添加」放在第一项并当作默认值）。作品库 / 所有作品不传，选项不变。
 */
function sortSelect(current, withAdded = false, withHits = false, addedLabel = "最近添加") {
  const added = withAdded ? `<option value="added_desc" ${current === "added_desc" ? "selected" : ""}>${addedLabel}</option>` : "";
  // 「命中从多到少」（v1.3.16）：只在「所有作品」的正文搜索结果态下出现（withHits）；
  // 其它时候这个值既不在下拉里、也不生效 —— 选着它的期间离开正文搜索，下拉回落显示第一项，
  // 本次选择留在 state 里，下次正文搜索时它还会重新出现并保持勾选。
  const hits = withHits ? `<option value="hits_desc" ${current === "hits_desc" ? "selected" : ""}>命中从多到少</option>` : "";
  return `<select class="sort-select" id="sort-select" aria-label="排序">${added}<option value="date_desc" ${current === "date_desc" ? "selected" : ""}>日期从新到旧</option><option value="date_asc" ${current === "date_asc" ? "selected" : ""}>日期从旧到新</option><option value="title_asc" ${current === "title_asc" ? "selected" : ""}>名称 A-Z</option><option value="words_desc" ${current === "words_desc" ? "selected" : ""}>字数从多到少</option><option value="images_desc" ${current === "images_desc" ? "selected" : ""}>图片从多到少</option><option value="rating_desc" ${current === "rating_desc" ? "selected" : ""}>评分从高到低</option>${hits}</select>`;
}

function renderWorks() {
  const author = state.activeAuthor;
  const body = bodySearchContext(state.workQuery);
  const filtered = collapseSerialWorks(state.works).filter(matchesReadFilter).filter(matchesAdvancedFilters);
  const works = body ? filtered.filter((work) => body.hitMap.has(work.id)) : filtered;
  // 分批渲染（v1.3.34）：正文搜索不再截断 200 篇，这页可能一下命中上千篇
  const shownWorks = works.slice(0, shownCountFor("works", works.length));
  const cards = shownWorks
    .map((work) => workCard(work, { selecting: state.bulkMode, extra: bodySearchSnippet(body, work.id) }))
    .join("");

  return renderShell(`
    <section class="topbar work-topbar">
      <div class="crumb-heading"><button class="back-button" title="${state.bulkMode ? "退出批量操作" : (state.authorReturnTo === "allWorks" ? "返回所有作品" : "返回作者库")}" data-action="${state.bulkMode ? "bulk-mode" : (state.authorReturnTo === "allWorks" ? "back-to-all-works" : "go-home")}">${icon("back", 20)}</button><div><p class="section-kicker">作者作品库${authorHomepageLinks(author)}</p><h1>${escapeHtml(author.name)}</h1></div></div>
      <div class="topbar-actions">${state.bulkMode ? `<strong class="bulk-count">已选 ${state.selectedWorkIds.size} 篇</strong>` : `<button class="icon-text-button" data-action="bulk-mode">${icon("more", 18)}<span>批量操作</span></button><button class="icon-text-button" data-action="edit-author" data-author-id="${author.id}">${icon("settings", 18)}<span>作者设置</span></button><button class="icon-text-button" data-action="dup-review" title="查同名 / 相似标题的作品，逐组决定留哪一篇；被隐藏的不出现在列表、搜索和计数里">${icon("search", 18)}<span>检查重复</span></button>${author.accounts > 0 ? `<button class="icon-text-button" data-action="author-unmerge" title="把这位融合作者拆回原来的各个账号，作品按来源还回去">${icon("back", 18)}<span>撤销融合</span></button>` : ""}<button class="icon-text-button" data-action="export-author-package" title="把这位作者名下的全部作品打成一个 zip（含正文与封面，不含收藏 / 评分 / 笔记这些私人记录）">${icon("download", 18)}<span>导出分享包</span></button><button class="icon-text-button" data-action="import-works">${icon("plus", 18)}<span>导入作品</span></button><button class="primary-button" data-action="sync-pixiv">${icon("sync", 18)}<span>作品同步</span></button>`}</div>
    </section>
    ${state.bulkMode ? bulkBar(works) : ""}
    <section class="library-content">
      <div class="library-tools">
        <div class="search-field-wrap"><label class="search-field"><span>${icon("search", 19)}</span><input id="work-search" type="search" placeholder="${searchPlaceholder()}" value="${escapeHtml(state.workQuery)}" autocomplete="off"></label>${state.searchField === "body" ? textSearchHistoryPanel() : ""}</div>
        ${searchFieldSelect(state.searchField)}
        <div class="filter-group" role="group" aria-label="版本状态">${STATUS_FILTERS.map(([value, label]) => `<button class="filter-button ${state.status === value ? "is-active" : ""}" data-action="status" data-status="${value}">${label}</button>`).join("")}</div>
        <button class="icon-text-button favorite-filter ${state.authorFavoritesOnly ? "is-active" : ""}" data-action="favorites-only">${icon("heart", 17)}<span>仅看收藏</span></button>
        <button class="icon-text-button favorite-filter images-filter ${state.imagesFilter === "has" ? "is-active" : ""}" data-action="images-only" title="只看有配图的作品（等同高级筛选里的「配图 · 有图」）">${icon("image", 17)}<span>仅看带图版</span></button>
        ${serialFilterButton(state.works)}
        ${characterNameToggle()}
        ${filterButton()}
        ${sortSelect(state.sort)}
      </div>
      ${filterPanel()}
      <div class="binding-bar"><div><strong>本地文件</strong><span>${author.previewDir ? "预览版目录已绑定" : "尚未绑定预览版目录"} · ${author.purchasedDir ? "完整版目录已绑定" : "尚未绑定完整版目录"}</span><em class="sync-status">Pixiv ${syncLabel(author.pixivLastSyncAt)}</em></div><div><button class="quiet-button" data-action="scan-preview">${icon("folder", 17)}关联预览版文件</button><button class="quiet-button" data-action="scan-purchased">${icon("upload", 17)}关联完整版文件</button></div></div>
      ${bodySearchHeader(body, works.length)}
      <div class="works-grid">${cards || bodySearchEmpty(body, works.length) || (body ? "" : renderEmptyWorks())}</div>
      ${loadMoreFooter("works", shownWorks.length, works.length)}
    </section>`);
}

function renderAllWorks() {
  const body = bodySearchContext(state.allWorksQuery);
  const filtered = collapseSerialWorks(state.allWorks).filter(matchesReadFilter).filter(matchesAdvancedFilters);
  // 正文结果模式：再叠一层「正文命中」集合（正文只有这页能做全库搜）
  const visible = body ? filtered.filter((work) => body.hitMap.has(work.id)) : filtered;
  // 「命中从多到少」（v1.3.16）：只在正文结果模式下生效；命中数相同的保持原顺序（日期新→旧）
  if (body && state.allWorksSort === "hits_desc") {
    visible.sort((left, right) => (Number(body.hitMap.get(right.id)?.hitCount) || 0) - (Number(body.hitMap.get(left.id)?.hitCount) || 0));
  }
  // 顶部「共 N 篇」：跟着筛选 / 正文搜索走（和底部「已显示 x / y 篇」的 y 同源）；
  // 正文扫描中还没出结果，先给个占位，免得中途闪一个 0
  const totalLabel = body && body.running ? "共 … 篇" : `共 ${visible.length} 篇`;
  // 瀑布流：只画前 allWorksShown 张，剩下的滚到底再说（库里一千四百多篇，一次铺完很卡）
  const shown = visible.slice(0, Math.max(ALL_WORKS_PAGE, state.allWorksShown));
  const cards = shown
    .map((work) => workCard(work, { showAuthor: true, series: "all", extra: bodySearchSnippet(body, work.id) }))
    .join("");
  // 底部「已显示 x / y」交给通用分页脚（v1.3.34 起三页共用一套）
  const footer = loadMoreFooter("allWorks", shown.length, visible.length);
  return renderShell(`
    <section class="topbar work-topbar"><div><p class="section-kicker">全部作者</p><div class="all-works-title"><h1>所有作品</h1><span class="works-total">${totalLabel}</span></div></div><div class="topbar-actions"><button class="icon-text-button" data-action="export-all">${icon("download", 18)}<span>导出清单</span></button></div></section>
    <section class="library-content">
      <div class="library-tools">
        <div class="search-field-wrap"><label class="search-field"><span>${icon("search", 19)}</span><input id="work-search" type="search" placeholder="${searchPlaceholder()}" value="${escapeHtml(state.allWorksQuery)}" autocomplete="off"></label>${state.searchField === "body" ? textSearchHistoryPanel() : ""}</div>
        ${searchFieldSelect(state.searchField)}
        ${synonymControl()}
        <div class="filter-group" role="group" aria-label="版本状态">${STATUS_FILTERS.map(([value, label]) => `<button class="filter-button ${state.status === value ? "is-active" : ""}" data-action="status" data-status="${value}">${label}</button>`).join("")}</div>
        <button class="icon-text-button favorite-filter ${state.allWorksFavoritesOnly ? "is-active" : ""}" data-action="favorites-only">${icon("heart", 17)}<span>仅看收藏</span></button>
        <button class="icon-text-button favorite-filter images-filter ${state.imagesFilter === "has" ? "is-active" : ""}" data-action="images-only" title="只看有配图的作品（等同高级筛选里的「配图 · 有图」）">${icon("image", 17)}<span>仅看带图版</span></button>
        ${serialFilterButton(state.allWorks)}
        ${characterNameToggle()}
        ${filterButton()}
        ${sortSelect(state.allWorksSort, true, Boolean(body), "加入时间由新到旧")}
      </div>
      ${filterPanel()}
      ${bodySearchHeader(body, visible.length) || '<div class="read-only-note">所有作品仅供搜索、筛选与打开查看。</div>'}
      <div class="works-grid">${cards || bodySearchEmpty(body, visible.length) || (body ? "" : '<div class="empty-state works-empty"><h2>没有符合条件的作品</h2></div>')}</div>
      ${footer}
    </section>`);
}

/** 作品卡右下角的「更多操作」按钮（v1.2.1 起点它直接开详情弹窗） */
function workMenuButton(work) {
  return `<button class="work-menu" title="查看详情" data-action="work-menu" data-work-id="${work.id}">${icon("more", 18)}</button>`;
}

/**
 * **唯一的作品卡渲染入口**（v1.3.38）。
 *
 * 基准就是「作者作品库」那张卡：封面（NEW / 状态与收藏徽标 / 角色名 / 书签 / 已读 / 三点）
 * → 日期 + 字数 → 评分星行（评分星 + 已读点 + 合集徽标）→ 标题 → 系列 → 标签。
 * 其它页面**只声明差异**，不再各写一份 —— 以前散在这九处，某处补了新块别处就漏
 *（v1.3.37「稍后再看没评分、没合集徽标」就是这么来的）。
 *
 * opts（全可选）：
 *   showAuthor   要作者名那一行。跨作者的页面都要开：所有作品 / 收藏夹 / 稍后再看 / 散篇 / 待补 / Pixiv 收藏
 *   selecting    批量选择模式：封面右下角换成勾选徽标
 *   selectAction 勾选徽标的 data-action（默认 toggle-select；待补工作台用 missing-toggle-select）
 *   leading      封面按钮组最前面追加的按钮（散篇的「散篇转正」）
 *   indexPrefix  标题前缀（系列里的序号）
 *   metaExtra    元信息行追加的 HTML（「Pixiv 已删」）
 *   series       "local"（本作者系列，默认，作者作品库用）/ "all"（跨作者，带 authorId）/ false
 *   extra        标签下面追加的整行 HTML（加入时间 / 正文命中片段 / 待补标记）
 */
function workCard(work, opts = {}) {
  const {
    showAuthor = false,
    selecting = false,
    selectAction = "toggle-select",
    leading = "",
    indexPrefix = "",
    metaExtra = "",
    series = "local",
    extra = "",
  } = opts;
  const selected = state.selectedWorkIds.has(work.id);
  const seriesHtml = series === false ? "" : series === "all" ? allWorkSeries(work) : workSeries(work);
  const corner = selecting
    ? `<button class="selection-badge ${selected ? "is-selected" : ""}" title="${selected ? "取消选择" : "选择作品"}" data-action="${selectAction}" data-work-id="${work.id}">${selected ? icon("check", 16) : ""}</button>`
    : `${leading}${workWatchLaterButton(work)}${workReadToggle(work)}${workMenuButton(work)}`;
  const author = showAuthor
    ? work.authorName
      ? `<button class="work-author is-link" title="打开「${escapeHtml(work.authorName)}」的作品库" data-action="open-author" data-author-id="${work.authorId}">${escapeHtml(work.authorName)}</button>`
      : `<p class="work-author"></p>`
    : "";
  return `
    <article class="work-card ${work.purchasedPath ? "is-purchased" : "is-unpurchased"} ${selecting ? "is-selecting" : ""}" data-work-id="${work.id}" tabindex="0">
      <div class="work-cover${work.isAi ? " has-ai" : ""}">${workCover(work)}${work.isAi ? '<span class="ai-badge" title="这篇是 AI 生成的（Pixiv 详情里标了 AI 生成）">AI</span>' : ""}${work.isNew ? '<span class="new-badge">NEW</span>' : ""}
        ${workBadges(work)}
        ${workCharacterNames(work)}
        ${corner}
      </div>
      <div class="work-copy">${author}<div class="work-meta"><p class="work-date">${dateLabel(work.releaseDate)}</p>${metaExtra}${workContentMeta(work)}</div>${workCardStars(work)}<h2 class="work-open" title="${escapeHtml(work.title)}">${indexPrefix}${escapeHtml(work.title)}</h2>${seriesHtml}${workTags(work)}${extra}</div>
    </article>`;
}

/* ============================ 作品详情弹窗（v1.2.0） ============================ */

/**
 * 作品详情弹窗：卡片上塞不下、或者只看一眼用不着的东西都放这儿 ——
 * 简介、完整标签、系列、我的记录（评分 / 阅读状态 / 笔记）、收藏夹、文件路径、Pixiv。
 *
 * 作品卡上的「三个点」现在**直接开这一页**，原来那个菜单的功能全部搬进来了。
 */
async function openWorkDetail(workId) {
  const work = findWork(workId);
  if (!work) { toast("没找到这篇作品，刷新一下", "error"); return; }
  state.workDetailId = workId;
  state.detailWorkSnapshot = work;
  state.detailSynopsisOpen = false;
  state.detailTagFocus = false;
  // 阅读版路径拿不到（没生成过）不算错误，只是那一行不显示
  const [collectionIds, readingPath] = await Promise.all([
    invoke("work_collections", { workId }),
    invoke("work_reading_path", { workId }).catch(() => ""),
  ]);
  state.detailCollectionIds = collectionIds;
  state.detailReadingPath = String(readingPath || "");
  showModal(modal(work.title, `<div id="work-detail-body">${workDetailBody()}</div>`, detailFooter(), "is-wide"));
  bindDetailExtras();
}

/** 详情弹窗底部：左边删除（危险动作放角落），右边关闭 */
function detailFooter() {
  // v1.3.2：「删除作品」旁加「彻底删除作品」—— 后者连磁盘文件一起清（送回收站）
  return `<button class="danger-button" data-action="detail-delete" data-work-id="${state.workDetailId}">${icon("more", 17)}删除作品</button><button class="danger-button" data-action="detail-delete-files" data-work-id="${state.workDetailId}">${icon("trash", 17)}彻底删除作品</button><span class="footer-spacer"></span><button class="quiet-button" data-action="close-modal">关闭</button>`;
}

/**
 * 详情页要显示的作者名。
 * 作者自己的作品库那条查询是 `'' AS author_name`（那一页本来就知道是谁），
 * 所以从作者列表和当前作者两处兜底 —— 否则从作者页点进详情会显示「未知作者」。
 */
function workAuthorName(work) {
  return work.authorName
    || state.authors.find((author) => author.id === work.authorId)?.name
    || state.activeAuthor?.name
    || "";
}

/** 详情副标题里的格式信息：有字数报字数，算不出字数的（MOBI / 坏 EPUB…）报格式名 */
function workFormatLabels(work) {
  const parts = [];
  if (work.wordCount) parts.push(wordCountLabel(work.wordCount));
  else if (work.fileFormat) parts.push(String(work.fileFormat).toUpperCase());
  if (work.imageCount > 0) parts.push(`${work.imageCount} 张配图`);
  return parts;
}

/**
 * 重画详情弹窗内容（改完评分 / 阅读状态 / 标签 / 收藏夹之后）。
 * **绝不重开弹窗** —— 重开会闪屏、丢滚动位置，和收藏夹选择器里踩过的是同一个坑。
 */
function refreshDetailDom() {
  const holder = document.querySelector("#work-detail-body");
  if (!holder || !state.workDetailId) return;
  holder.innerHTML = workDetailBody();
  bindEvents();
  bindDetailExtras();
}

/** 笔记 / 标签是文本框，靠 `change`（失焦）和 Enter 落盘，不能用 data-action 走点击委托 */
function bindDetailExtras() {
  const textarea = document.querySelector("#work-detail-note");
  if (textarea) textarea.addEventListener("change", () => saveDetailNote());
  const tagInput = document.querySelector("#work-detail-tag-input");
  if (tagInput) {
    tagInput.addEventListener("keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); addDetailTag(); } });
    // 连着加好几个标签时，重画详情会把焦点抢走 —— 还站在标签框里就还它焦点
    if (state.detailTagFocus) tagInput.focus();
  } else {
    state.detailTagFocus = false;
  }
}

/** 把笔记输入框里的内容收下来写库。返回是否有改动。 */
function captureDetailNote() {
  const textarea = document.querySelector("#work-detail-note");
  if (!textarea || !state.workDetailId) return false;
  const work = detailWork();
  const value = textarea.value.trim().slice(0, 200);
  if (!work || (work.note || "") === value) return false;
  work.note = value;
  invoke("set_work_meta", { workId: state.workDetailId, readState: null, rating: null, note: value })
    .catch((error) => toast(`笔记没保存：${error}`, "error"));
  return true;
}

async function saveDetailNote() {
  const textarea = document.querySelector("#work-detail-note");
  if (!textarea || !state.workDetailId) return;
  const work = detailWork();
  if (!work) return;
  const value = textarea.value.trim().slice(0, 200);
  if ((work.note || "") === value) return;
  try {
    await invoke("set_work_meta", { workId: state.workDetailId, readState: null, rating: null, note: value });
    work.note = value;
    toast("笔记已保存", "success");
  } catch (error) {
    toast(`笔记没保存：${error}`, "error");
  }
}

/** 改阅读状态 / 评分：先把还压在输入框里的笔记收掉，避免重画时丢掉 */
async function setDetailMeta(patch) {
  if (!state.workDetailId) return;
  captureDetailNote();
  const work = detailWork();
  try {
    await invoke("set_work_meta", { workId: state.workDetailId, readState: null, rating: null, note: null, ...patch });
    if (work) Object.assign(work, patch);
    if ((Number(patch.readState) === 2 || Number(patch.rating) > 0) && state.homeView === "watchLater" && !state.activeAuthor) {
      await refreshWatchLater();
      render();
    }
    refreshDetailDom();
  } catch (error) {
    toast(String(error), "error");
  }
}

/** 卡片上的阅读状态点：点一下循环 未读 → 在读 → 已读 → 未读 */
async function cycleReadState(workId) {
  const work = findWork(workId);
  if (!work) return;
  const next = (Number(work.readState) + 1) % 3;
  try {
    await invoke("set_work_meta", { workId, readState: next, rating: null, note: null });
    if (next === 2 && state.homeView === "watchLater" && !state.activeAuthor) {
      await refreshWatchLater();
      render();
      toast("已标为已读，并移出稍后再看", "success");
      return;
    }
    work.readState = next;
    // 标成已读 ⇒ 顺手把封面上的 NEW 去掉（与后端一致：标过已读就不算「新」了，v1.2.40）
    if (next === 2) work.isNew = false;
    render();
  } catch (error) {
    toast(String(error), "error");
  }
}

/**
 * 卡片左下角那个一键「标为已读」（v1.2.9）：没读过 → 已读，已读 → 未读。
 *
 * 和三档循环的 `cycleReadState` 有意分开：循环那个从「已读」点一下会掉回「未读」，
 * 想连着标一批就不敢按。这条只做两个状态之间的一步切换。
 */
async function toggleWorkRead(workId) {
  const work = findWork(workId);
  if (!work) return;
  const read = Number(work.readState || 0) === 2;
  const next = read ? 0 : 2;
  try {
    await invoke("set_work_meta", { workId, readState: next, rating: null, note: null });
    if (next === 2 && state.homeView === "watchLater" && !state.activeAuthor) {
      await refreshWatchLater();
      render();
      toast("已标为已读，并移出稍后再看", "success");
      return;
    }
    work.readState = next;
    if (next === 2) work.isNew = false;
    // 就地改完重画，不重查列表 —— 重查会把「所有作品」的瀑布流退回第一屏
    render();
    toast(read ? "已标为未读" : "已标为已读", "success");
  } catch (error) {
    toast(String(error), "error");
  }
}

function detailPathRow(label, path, extra = "") {
  const value = String(path || "").trim();
  if (!value) return `<div class="detail-path"><dt>${label}</dt><dd class="is-empty">未绑定</dd></div>`;
  return `<div class="detail-path"><dt>${label}</dt><dd><span class="detail-path-text" title="${escapeHtml(value)}">${escapeHtml(value)}</span><span class="detail-path-actions"><button class="quiet-button" data-action="detail-open-path" data-path="${escapeHtml(value)}">打开</button><button class="quiet-button" data-action="detail-open-dir" data-path="${escapeHtml(value)}">所在目录</button>${extra}</span></dd></div>`;
}

/** 详情里的简介展开/收起。只是本地的显示状态，不落盘。 */
function toggleDetailSynopsis() {
  state.detailSynopsisOpen = !state.detailSynopsisOpen;
  refreshDetailDom();
}

/**
 * 详情里改标签（v1.2.2）：原来那个「编辑标签」弹窗整个并进来了 ——
 * 加 / 删都当场落库，不再有「保存标签」按钮（弹窗那套要先攒着改再一次性存，手滑关掉就白改）。
 */
function detailTagList(work) {
  return String(work?.tags || "").split("|").map((tag) => tag.trim()).filter(Boolean);
}

async function writeDetailTags(tags) {
  const work = detailWork();
  if (!work) return;
  captureDetailNote();
  try {
    await invoke("update_work_tags", { workId: state.workDetailId, tags });
    work.tags = tags.join("|");
    await refreshAfterDetailChange();
    toast("标签已更新", "success");
  } catch (error) {
    toast(`标签没保存：${error}`, "error");
  }
}

async function addDetailTag() {
  const input = document.querySelector("#work-detail-tag-input");
  const work = detailWork();
  if (!input || !work) return;
  const value = input.value.trim();
  if (!value) return;
  const tags = detailTagList(work);
  if (tags.includes(value)) { input.value = ""; toast("这个标签已经有了", "info"); return; }
  state.detailTagFocus = true;
  await writeDetailTags([...tags, value]);
}

async function removeDetailTag(index) {
  const work = detailWork();
  if (!work) return;
  const tags = detailTagList(work);
  if (index < 0 || index >= tags.length) return;
  await writeDetailTags(tags.filter((_, position) => position !== index));
}

/**
 * 把「此刻屏幕上那个列表」重新拉一遍（只取数据，不重画）。
 *
 * 六个列表页各有各的数据源，漏掉一个就会出现「改完得先换个页面再回来才对」——
 * v1.2.9 用户报的「重新下载 EPUB 版并绑定后封面带图版角标不刷新」就是这么来的：
 * 当时只照顾了作者库和所有作品，站在系列页 / 收藏夹 / 浏览历史 / 待补工作台上都刷不到。
 */
async function refreshVisibleList() {
  if (state.activeAuthor) {
    await refreshWorks();
    // 系列页的作品列表来自 list_series_works，是另一份数据，不一起刷还是旧的
    await refreshSeriesView();
    return;
  }
  if (state.homeView === "allWorks") await refreshAllWorks();
  else if (state.homeView === "filterViews") await refreshAllWorks();
  else if (state.homeView === "collections") {
    await refreshCollections();
    if (state.activeCollection) await refreshCollectionWorks();
  } else if (state.homeView === "history") await refreshHistory();
  else if (state.homeView === "watchLater") await refreshWatchLater();
  else if (state.homeView === "missingFull") await refreshMissingFull();
  // 散篇页和 Pixiv 收藏页的卡片上也有收藏角标（心形）—— 漏掉这两条，用户在那边点完收藏，
  // 角标要等换页才变（2026-10-12 用户报的就是散篇）。散篇走 list_stray_works；
  // 收藏页只是重读本地镜像，不联网。
  else if (state.homeView === "stray") await refreshStrayWorks();
  else if (state.homeView === "pixivBookmarks") await refreshPixivBookmarks();
}

/**
 * 把「字数」补到**已经在屏幕上**的那几张作品卡上（v1.2.21）。
 *
 * 为什么不省事直接 `render()`：字数补算是后台异步落地的，落地那一刻用户很可能正在
 * 搜索框里打字 —— 一次重绘就把焦点和刚敲进去的字全抹了（v1.2.15 踩过同一类）。
 * 所以只做外科式修补：换掉每张卡 `.work-meta` 里 `.work-word-count` 的文本，
 * 原来没有这块（字数从 -1 变成真数字）就在日期后面插一个。
 * 算不出字数的（0 / -1，比如 EPUB）保持原样 —— 那格该显示的还是格式名。
 */
function patchWorkWordCounts() {
  document.querySelectorAll(".work-card[data-work-id]").forEach((card) => {
    const work = findWork(Number(card.dataset.workId));
    const label = work ? wordCountLabel(Number(work.wordCount) || 0) : "";
    if (!label) return;
    const meta = card.querySelector(".work-meta");
    if (!meta) return;
    const holder = meta.querySelector(".work-word-count");
    if (holder) { holder.textContent = label; return; }
    const span = document.createElement("span");
    span.className = "work-word-count";
    span.textContent = label;
    const date = meta.querySelector(".work-date");
    if (date) date.insertAdjacentElement("afterend", span);
    else meta.appendChild(span);
  });
}

/**
 * 详情弹窗里做完「会影响卡片显示」的改动之后收尾：
 * 刷新当前这一页的列表 + 重画详情（**不关弹窗**）。
 */
async function refreshAfterDetailChange() {
  await refreshActiveAuthor();
  // 绑定完整版 / 切完整版预览版 / 重新下载阅读版都会改文件路径，SQL 触发器顺手把
  // word_count 标回 -1。这里就地把当前详情这篇补算掉 —— 否则卡片上要等下次开软件
  // 那轮全库补算才有字数。
  await recountWorkWordCount(state.workDetailId);
  const before = findWork(state.workDetailId);
  if (before) state.detailWorkSnapshot = before;
  await refreshVisibleList();
  // 重查完再拿一次：能拿到就换成列表里那份（最新数据），拿不到（被筛选踢出去了）
  // 就留着上面那份快照，详情继续画。
  const after = findWork(state.workDetailId);
  if (after) state.detailWorkSnapshot = after;
  render();
  refreshDetailDom();
}

/**
 * 只补算这一篇的字数（详情里改完文件路径后调）。
 *
 * 走的是同一个后台命令，只是带上 workId —— 库里还有别的未算作品时，不至于因为
 * 「改了一篇」就把整库重新扫一遍。正文读不出来的（EPUB / HTML）会落成 0，
 * 按既有规矩显示格式名，不会变成空白。
 */
async function recountWorkWordCount(workId) {
  if (!workId) return;
  try {
    await invoke("refresh_word_counts", { limit: 1, workId });
  } catch (error) {
    console.log("单篇字数补算跳过:", error);
  }
}

/** 详情里切「完整版 / 预览版」：不关弹窗，改完原地刷新（原来的菜单版是关掉弹窗再刷） */
async function detailSetVersion(workId, asFull) {
  captureDetailNote();
  try {
    await invoke(asFull ? "mark_work_as_full" : "mark_work_as_preview", { workId });
  } catch (error) {
    toast(String(error), "error");
    return;
  }
  await refreshAfterDetailChange();
  toast(asFull ? "已设为完整版" : "已设为预览版", "success");
}

/** 详情里绑定**预览版**文件（v1.2.83）：点按钮走这里，拖拽走 `handleDropToBind`。 */
async function detailBindPreview(workId) {
  const picked = await open({
    multiple: false,
    filters: [{ name: "文本 / 电子书", extensions: ["txt", "md", "html", "htm", "epub", "mobi", "azw3", "pdf", "docx", "doc"] }],
  });
  if (!picked) return;
  try {
    await invoke("bind_work_preview", { workId, path: picked });
  } catch (error) {
    toast(String(error), "error");
    return;
  }
  await refreshAfterDetailChange();
  toast("已绑定本地预览版内容", "success");
}

/** 换过封面的作品记一个时间戳：给封面 URL 加缓存破坏参数（v1.3.11，见 workCover）。 */
function markCoverFresh(workId) {
  state.coverBusts[Number(workId)] = Date.now();
}

/** 详情里绑定**封面**（v1.2.83）：有完整版就进完整版目录、否则进预览版目录，同名同主名。 */
async function detailBindCover(workId) {
  const picked = await open({
    multiple: false,
    filters: [{ name: "图片", extensions: ["jpg", "jpeg", "png", "webp", "gif", "bmp"] }],
  });
  if (!picked) return;
  try {
    await invoke("bind_work_cover", { workId, path: picked });
  } catch (error) {
    toast(String(error), "error");
    return;
  }
  markCoverFresh(workId);
  await refreshAfterDetailChange();
  toast("已绑定封面", "success");
}

/** 详情里绑定完整版文件 */
async function detailBindFile(workId) {
  captureDetailNote();
  const path = await open({
    directory: false,
    multiple: false,
    filters: [{ name: "作品文件", extensions: ["txt", "md", "html", "htm", "xhtml", "epub", "mobi", "azw", "azw3", "fb2", "lit", "pdf", "docx", "doc"] }],
  });
  if (!path) return;
  let movedPath = "";
  try {
    // v1.2.51：搬进完整版目录 + 按标题命名（以前只写路径、文件原地不动）
    movedPath = await invoke("bind_work_moving_to_purchased", { workId, path });
  } catch (error) {
    toast(String(error), "error");
    return;
  }
  // 同上：就地改这一篇，别只指望列表刷新（v1.2.52）
  const boundWork = findWork(workId);
  if (boundWork && movedPath) boundWork.purchasedPath = movedPath;
  state.detailReadingPath = await invoke("work_reading_path", { workId }).catch(() => "");
  await refreshAfterDetailChange();
  toast("已绑定本地完整版内容", "success");
}

/**
 * 拖放绑定（v1.2.42）：从资源管理器把文件拖进窗口，松手时指针若落在那块虚框上，
 * 就把它绑成当前这篇作品的完整版。
 *
 * 用的是**窗口级**的拖放事件（网页那套 HTML5 拖放在桌面壳里拿不到真实文件路径），
 * 所以落点得自己判 —— `elementFromPoint` 比矩形比较稳（被别的东西挡着也认得出来）。
 * 事件给的是**物理像素**，要按 devicePixelRatio 换算成 CSS 像素才能和
 * getBoundingClientRect / elementFromPoint 对上。
 */
function dropZoneAt(position) {
  if (!position) return null;
  const ratio = window.devicePixelRatio || 1;
  const x = Number(position.x ?? 0) / ratio;
  const y = Number(position.y ?? 0) / ratio;
  const hit = document.elementFromPoint(x, y);
  // 详情里的「拖动到此绑定完整版」和系列页的「拖动绑定合集文件」都是拖放区（v1.2.68）
  // 详情页三个绑定区 + 系列页那个合集区（v1.2.83 起详情页有三个）
  // 设置页那块导入区（v1.3.18）也是拖放区，但它收文件夹，见 handleDropToBind 里的分流
  return hit && hit.closest ? hit.closest("#bind-drop-zone, #preview-drop-zone, #cover-drop-zone, #bundle-drop-zone, #import-drop-zone, #single-drop-zone") : null;
}

function highlightDropZone(zone) {
  document.querySelectorAll("#bind-drop-zone, #preview-drop-zone, #cover-drop-zone, #bundle-drop-zone, #import-drop-zone, #single-drop-zone").forEach((el) => {
    el.classList.toggle("is-drop-active", el === zone);
  });
}

async function handleDropToBind(payload) {
  const zone = dropZoneAt(payload?.position);
  highlightDropZone(null);
  // 拖到别处松手 = 什么都不做（照样清掉高亮）
  if (!zone) return;
  const paths = Array.isArray(payload?.paths) ? payload.paths : [];
  if (!paths.length) return;
  // 设置页那块导入区单独分流（v1.3.18）：文件和**文件夹**都收（有人会把分享包解压了再拖过来），
  // 也不套用下面「只能一个 / 必须是文件」那两条 —— 那是绑定，这是另一件事。
  if (zone.id === "import-drop-zone") {
    if (paths.length > 1) toast("一次只导入一个分享包，这次只用了第一个", "info");
    await runImportData(paths[0]);
    return;
  }
  // 「新建作品 → 文件」的拖放区（v1.3.48）：只把路径填进去，不替用户点「预览新建结果」——
  // 和「选择文件」按钮保持同一个节奏，勾选与确认交给弹窗自己那两步。
  if (zone.id === "single-drop-zone") {
    if (paths.length > 1) toast("「文件」方式一次只收一个，这次只用了第一个", "info");
    const one = String(paths[0]);
    if (!/\.[A-Za-z0-9]{1,8}$/.test(one)) {
      toast("这是一个文件夹 —— 整批导入请切到「文件夹」方式", "error");
      return;
    }
    const input = document.querySelector('#single-import-form [name="singlePath"]');
    if (!input) return;
    input.value = one;
    toast(`已选：${one.split(/[\\/]/).pop()}`, "success");
    return;
  }
  if (paths.length > 1) toast("一次只能绑一个文件，这次只用了第一个", "info");
  const path = paths[0];
  // ⚠️ 目录要自己拦：后端的 bind_work 只拒绝「封面图 / 配图文件夹」，普通文件夹会被直接绑上。
  // 没扩展名就当成文件夹（罕见情况下会误伤无扩展名的文件，那时提示也算合理）。
  if (!/\.[A-Za-z0-9]{1,8}$/.test(path)) {
    toast("请拖文件，不是文件夹", "error");
    return;
  }
  // 拖到系列页那块 ⇒ 走合集流程（v1.2.68）
  if (zone.id === "bundle-drop-zone") {
    await startSeriesBundle(path);
    return;
  }
  const workId = Number(state.workDetailId) || 0;
  if (!workId) return;
  // 详情页另外两个绑定区（v1.2.83）：预览版 / 封面
  if (zone.id === "preview-drop-zone" || zone.id === "cover-drop-zone") {
    const isCover = zone.id === "cover-drop-zone";
    try {
      await invoke(isCover ? "bind_work_cover" : "bind_work_preview", { workId, path });
    } catch (error) {
      toast(String(error), "error");
      return;
    }
    if (isCover) markCoverFresh(workId);
    await refreshAfterDetailChange();
    toast(isCover ? "已绑定封面" : "已绑定本地预览版内容", "success");
    return;
  }
  captureDetailNote();
  let movedPath = "";
  try {
    // v1.2.51：和详情按钮同一条路 —— 搬进完整版目录 + 按标题命名
    movedPath = await invoke("bind_work_moving_to_purchased", { workId, path });
  } catch (error) {
    toast(String(error), "error");
    return;
  }
  // 拿到最终落地的路径就**就地改这一篇**（v1.2.52）：详情可能开在任何页面上，
  // 「刷新当前列表」那条链未必覆盖得到，光靠它会留着老路径
  const boundWork = findWork(workId);
  if (boundWork && movedPath) boundWork.purchasedPath = movedPath;
  state.detailReadingPath = await invoke("work_reading_path", { workId }).catch(() => "");
  await refreshAfterDetailChange();
  toast("已绑定本地完整版内容", "success");
}

/**
 * 绑定完整版之后的后台压缩（v1.3.50）：后端在绑完之后另起一条线程压这一本，
 * 绑定那条命令不等它。前端这里只做两件事 —— 把它显示成浮层（跟批量那头长一样），
 * 收尾时弹一句省了多少。
 *
 * 抢不抢浮层有讲究：批量那边自己会先把 `state.syncTask` 立起来，本函数只在
 * 「当前没有任务」或「当前这个任务本来就是我立的」时才动手，免得把别人的进度顶掉。
 */
function installAutoEpubCompressWatch() {
  if (!window.__TAURI_INTERNALS__) return;
  listen("epub-image-compress-progress", (event) => {
    const payload = event?.payload || {};
    if (payload.done) {
      if (state.syncTask && state.syncTask.auto) {
        state.syncTask = null;
        render();
      }
      const saved = Number(payload.savedBytes) || 0;
      if (saved > 0 && payload.title) {
        toast(`《${payload.title}》的插图压好了，省了 ${formatMegabytes(saved)}`, "success");
      }
      return;
    }
    if (state.syncTask && !state.syncTask.auto) return;
    const total = Number(payload.total) || 0;
    const current = Number(payload.current) || 0;
    const fresh = !state.syncTask;
    state.syncTask = {
      kind: "epub-compress",
      auto: true,
      label: "正在压缩 EPUB 插图",
      title: payload.title || "",
      current,
      total,
      unit: total ? "张" : "",
      cancelAction: "cancel-epub-image-compress",
      cancelText: "停止压缩",
    };
    if (fresh) render();
    else updateSyncFloater();
  }).catch(() => {});
  // 自动转换（v1.3.53）：绑进库的 PDF / Word 转好之后后端会发这一条。
  //
  // 光弹提示不够（v1.3.58）：后端此时已经把 purchased_path 换成新 epub、字数标成 -1，
  // 但页面上的数据还是旧的 —— 详情里「完整版」仍指着 docx，非得点「阅读」碰巧触发
  // 重新拉数据才刷过来。所以这里跟手动【转换为 EPUB】一样补一次刷新：详情正开着
  // 这篇就原地重画（不关弹窗），没开着就只更新列表与卡片。
  listen("epub-convert-done", async (event) => {
    const payload = event?.payload || {};
    if (!payload.title) return;
    toast(`《${payload.title}》已自动转成 EPUB`, "success");
    const workId = Number(payload.workId) || 0;
    try {
      const detailOpen =
        workId > 0 &&
        Number(state.workDetailId) === workId &&
        document.querySelector("#work-detail-body");
      if (detailOpen) {
        await refreshAfterDetailChange();
      } else {
        await refreshVisibleList();
        render();
      }
    } catch (error) {
      console.log("EPUB 转换后刷新跳过:", error);
    }
  }).catch(() => {});
}

/**
 * 装窗口级的拖放监听（只在桌面壳里有；浏览器预览里没有这套事件，直接不装 ——
 * 那块区域还在，只是个静态提示）。
 */
function installDropToBind() {
  if (!window.__TAURI_INTERNALS__) return;
  const mark = (payload) => highlightDropZone(dropZoneAt(payload?.position));
  listen("tauri://drag-enter", (event) => mark(event.payload)).catch(() => {});
  listen("tauri://drag-over", (event) => mark(event.payload)).catch(() => {});
  listen("tauri://drag-leave", () => highlightDropZone(null)).catch(() => {});
  listen("tauri://drag-drop", (event) => { void handleDropToBind(event.payload); }).catch(() => {});
}

/** 详情里切带图版 */
async function detailToggleImages(workId) {
  captureDetailNote();
  await invoke("toggle_has_images", { workId });
  await refreshAfterDetailChange();
}

/** 详情里的「重新下载 HTML / EPUB / TXT 版并绑定」。跑的是原来菜单里那三个按钮的老逻辑。 */
async function detailDownload(workId, format) {
  if (format === "txt") { await redownloadNovelTxt(workId); return; }
  await downloadReadingVersion(workId, format === "epub" ? "epub" : format === "pdf" ? "pdf" : "html");
}

/**
 * 详情里的「转换为 EPUB」（v1.3.53）。
 *
 * 把当前绑定的 PDF / Word **就地**转成同目录同名的 epub（后端负责），源文件不动；
 * 旁边已经有同名 epub 的，后端回 `skipped` —— 这里只提示一句，绝不覆盖。
 * 转完完整版指向新 epub，字数由 `refreshAfterDetailChange()` 里那一轮补算重新算。
 */
async function convertWorkToEpub(workId, trigger) {
  const work = findWork(workId) || state.detailWorkSnapshot;
  const label = work ? `《${work.title}》` : "这篇";
  const idleText = trigger ? trigger.textContent : "";
  if (trigger) {
    trigger.disabled = true;
    trigger.textContent = "正在转换…";
  }
  try {
    const summary = await invoke("convert_work_to_epub", { workId });
    if (summary && summary.skipped) {
      toast(`${label}旁边已经有同名 EPUB，没有覆盖`, "info");
      return;
    }
    const size = summary && summary.bytes ? `、${(summary.bytes / 1048576).toFixed(1)} MB` : "";
    const detail = summary ? `${summary.chars} 字、${summary.images} 张图${size}` : "";
    toast(`转好了：${label}${detail ? `（${detail}）` : ""}`, "success");
    await refreshAfterDetailChange();
  } catch (error) {
    toast(String(error || "转换失败"), "error");
  } finally {
    if (trigger) {
      trigger.disabled = false;
      trigger.textContent = idleText || "转换为 EPUB";
    }
  }
}

/** 详情里的删除作品。详情可以从任意页面打开，所以用 detailWork 找（列表里没有也靠快照兜住）。 */
function detailDeleteWork(workId) {
  const work = findWork(workId) || state.detailWorkSnapshot;
  if (!work) return;
  confirmAction("确认删除作品", `删除“${work.title}”只会移除软件记录和路径绑定，不会删除磁盘中的原始文件。`, "删除作品", async () => {
    await invoke("delete_work", { workId });
    closeModal();
    state.workDetailId = null;
    state.detailWorkSnapshot = null;
    await refreshAfterDetailChange();
    toast("作品记录已删除，原始文件未受影响", "success");
  });
}

/**
 * 详情里的**彻底删除**（v1.3.2）：记录和磁盘文件一起清。
 *
 * 后端把绑定的正文（完整版 / 预览版那份）、封面、以及正文旁的同名附属物
 * （`{主名}_images/` 配图目录、同名 html / epub / jpg）送进 **Windows 回收站**
 * —— 不是物理删除，能在系统回收站里还原；正被别的作品绑着的（合集共享）自动保留。
 * 绑定正文送回收站失败时后端中止且**不删记录**（可以再点一次重试）。
 */
function detailDeleteWorkWithFiles(workId) {
  const work = findWork(workId) || state.detailWorkSnapshot;
  if (!work) return;
  const names = [];
  const bound = work.purchasedPath || work.previewPath || "";
  if (bound) names.push(String(bound).split(/[\\/]/).pop());
  if (work.coverPath) names.push(String(work.coverPath).split(/[\\/]/).pop());
  // ⚠️ confirmAction 会对整段文案做一次转义，这里一律传**原文**（别再自己 escape，会双重转义）
  const detail = names.length
    ? `送进回收站的文件：${names.join("、")}。`
    : "这篇没有绑定本地文件，只会删除记录。";
  confirmAction("确认彻底删除作品", `将删除“${work.title}”的记录，并把它绑定的文件与封面送进回收站（可在系统回收站还原，不是物理删除）。${detail}`, "彻底删除", async () => {
    let result;
    try {
      result = await invoke("delete_work_with_files", { workId });
    } catch (error) {
      toast(String(error), "error");
      return;
    }
    closeModal();
    state.workDetailId = null;
    state.detailWorkSnapshot = null;
    await refreshAfterDetailChange();
    const bits = [`${result?.recycled || 0} 个文件已送进回收站`];
    if (result?.skippedShared) bits.push(`${result.skippedShared} 个文件还绑着其他作品、已保留`);
    if (result?.failed) bits.push(`${result.failed} 个文件没能删除`);
    toast(`已彻底删除“${work.title}”：${bits.join("；")}`, result?.skippedShared || result?.failed ? "info" : "success");
  });
}

/**
 * 详情弹窗当前这一篇。
 *
 * 为什么不能直接用 `findWork`：列表重查会**按当前筛选剔除掉不再符合条件的作品**
 * —— 在「完整版」筛选里把一篇设成预览版，重查后它就不在 `state.works` 里了，
 * 详情立刻变成「这篇作品已经不在了」（v1.2.x 用户报的）。所以详情一开就把这篇存进
 * `state.detailWorkSnapshot`，列表里找不到时回落到快照 —— 弹窗开着的样子不变。
 */
function detailWork() {
  return findWork(state.workDetailId) || state.detailWorkSnapshot || null;
}

function workDetailBody() {
  const work = detailWork();
  if (!work) return '<p class="match-note">这篇作品已经不在了，关掉重新打开一次。</p>';
  const rating = Number(work.rating) || 0;
  const readState = Number(work.readState) || 0;
  const collectionNames = (state.detailCollectionIds || [])
    .map((id) => state.collections.find((item) => item.id === id)?.name)
    .filter(Boolean);
  const tags = String(work.tags || "").split("|").map((tag) => tag.trim()).filter(Boolean);
  const stars = [1, 2, 3, 4, 5].map((value) => `<button class="detail-star ${value <= rating ? "is-on" : ""}" title="给 ${value} 星" data-action="detail-rate" data-rating="${value}">${icon(value <= rating ? "starFilled" : "star", 19)}</button>`).join("");
  const seriesText = work.seriesId && work.seriesTitle
    ? `${escapeHtml(work.seriesTitle)}${work.seriesOrder > 0 ? ` · 第 ${work.seriesOrder} 篇` : ""}`
    : "未加入系列";
  const cover = work.coverPath
    ? `<img src="${asset(work.coverPath)}${state.coverBusts[work.id] ? `?t=${state.coverBusts[work.id]}` : ""}" alt="${escapeHtml(work.title)} 的封面" onerror="this.remove()">`
    : `<span class="detail-cover-placeholder">${icon("image", 30)}</span>`;
  const pixivUrl = work.pixivNovelId ? `https://www.pixiv.net/novel/show.php?id=${work.pixivNovelId}` : "";
  // 作者主页（v1.2.33）：没有主页就不画那颗按钮
  const authorHome = authorById(work.authorId)?.homepage || "";
  const authorName = workAuthorName(work);
  // 副标题：日期 · 完整版/预览版 · 字数（或格式）· 配图数
  const meta = [dateLabel(work.releaseDate), work.purchasedPath ? "完整版" : "预览版", ...workFormatLabels(work)];
  // 简介在 Pixiv 那边是 HTML（`<br />`、`<a>`…），这里取纯文本判长度、取净化后的 HTML 去显示
  const synopsis = synopsisPlainText(work.synopsis);
  // 只有长到会顶掉下面内容时才给「展开/收起」，短简介直接铺开
  const synopsisLong = synopsis.length > 140;
  const synopsisOpen = !synopsisLong || state.detailSynopsisOpen;
  const readingPath = String(state.detailReadingPath || "");
  // 简介只有两态：有内容 / 空。空的一律说「作者没写简介」—— 不管有没有向 Pixiv 问过，
  // 都不再提示「去设置里补抓」（那会让用户白等一轮还喂风控）。
  const synopsisBody = synopsis
    ? `<p class="detail-synopsis ${synopsisOpen ? "" : "is-clamped"}">${synopsisHtml(work.synopsis)}</p>${synopsisLong ? `<button class="quiet-button detail-more" data-action="detail-toggle-synopsis">${state.detailSynopsisOpen ? "收起简介" : "展开全文"}</button>` : ""}`
    : '<p class="match-note">作者没写简介</p>';
  // 阅读版和正文指向同一个文件时就不必单列一行
  const showReadingRow = Boolean(readingPath) && readingPath !== work.purchasedPath && readingPath !== work.previewPath;
  // 「设置作者」块（v1.3.17）：只给「新建作品」加进来的本地作品显示（没有 Pixiv ID 的那些）。
  // 散篇 / Pixiv 同步来的不显示 —— 它们有现成的「散篇转正」和作者主页那条路。
  const setAuthorBlock = !work.pixivNovelId ? `
    <section class="detail-block">
      <h4>设置作者</h4>
      <p class="detail-plain">当前：${authorName ? escapeHtml(authorName) : "未知作者"}</p>
      <div class="detail-author-set">
        <input id="work-detail-author-input" type="text" maxlength="60" placeholder="输入作者名，回车即归到该作者（没有就新建）" autocomplete="off">
        <button class="quiet-button" data-action="detail-set-author-name" data-work-id="${work.id}">${icon("check", 16)}直接设置作者</button>
        <button class="quiet-button" data-action="detail-pick-author" data-work-id="${work.id}">${icon("user", 16)}加入已有作者</button>
      </div>
      <p class="match-note">归到别的作者后，这篇绑定的正文 / 封面会搬进那位作者的文件夹；合集必须整包一起搬。</p>
    </section>` : "";

  return `
    <div class="detail-head">
      <div class="detail-cover">${cover}</div>
      <div class="detail-head-copy">
        <h3>${escapeHtml(work.title)}</h3>
        <p class="detail-author">${authorName ? `<button class="work-author is-link" data-action="detail-open-author" data-author-id="${work.authorId}">${escapeHtml(authorName)}</button>` : "未知作者"}${meta.map((item) => `<span class="detail-sep">·</span><span>${escapeHtml(item)}</span>`).join("")}</p>
        <div class="detail-quick">
          <button class="primary-button" data-action="detail-open-work" data-work-id="${work.id}">${icon("arrow", 18)}<span>打开${work.purchasedPath ? "完整版" : "预览版"}</span></button>
          ${pixivUrl ? `<button class="detail-pixiv-button detail-work-link" data-action="detail-open-pixiv" data-url="${escapeHtml(pixivUrl)}" title="在浏览器里打开 Pixiv 原页" aria-label="在浏览器里打开 Pixiv 原页">${icon("link", 18)}<span class="detail-link-pill">作品</span></button>` : ""}
        ${authorHome ? `<button class="detail-pixiv-button detail-author-home" data-action="open-external-url" data-url="${escapeHtml(authorHome)}" title="在浏览器里打开作者主页：${escapeHtml(authorHome)}" aria-label="在浏览器里打开作者主页">${icon("link", 18)}<span class="detail-link-pill">作者</span></button>` : ""}
        </div>
      </div>
    </div>

    ${setAuthorBlock}

    <section class="detail-block">
      <h4>简介</h4>
      ${synopsisBody}
    </section>

    <section class="detail-block">
      <h4>标签</h4>
      ${tags.length ? `<div class="detail-tags is-editable">${tags.map((tag, index) => `<span>${icon("tag", 12)}${escapeHtml(tag)}<button class="detail-tag-remove" title="删除标签「${escapeHtml(tag)}」" data-action="detail-remove-tag" data-index="${index}">${icon("x", 12)}</button></span>`).join("")}</div>` : '<p class="match-note">还没有标签。</p>'}
      <div class="detail-tag-add"><input id="work-detail-tag-input" type="text" maxlength="40" placeholder="输入标签后按 Enter 添加" autocomplete="off"></div>
    </section>

    <section class="detail-block">
      <h4>系列</h4>
      <p class="detail-plain">${seriesText}</p>
      ${state.activeAuthor ? `<button class="quiet-button" data-action="detail-series" data-work-id="${work.id}">${icon("series", 16)}调整系列</button>` : ""}
    </section>

    <section class="detail-block">
      <h4>我的记录</h4>
      <div class="detail-row">
        <span class="detail-label">阅读状态</span>
        <div class="filter-group" role="group" aria-label="阅读状态">${READ_STATE_LABELS.map((label, value) => `<button class="filter-button ${readState === value ? "is-active" : ""}" data-action="detail-read-state" data-read-state="${value}">${label}</button>`).join("")}</div>
      </div>
      <div class="detail-row">
        <span class="detail-label">我的评分</span>
        <div class="detail-stars">${stars}<button class="quiet-button detail-clear-rating ${rating ? "" : "is-hidden"}" data-action="detail-rate" data-rating="0">清除</button></div>
      </div>
      <div class="detail-row is-stacked">
        <span class="detail-label">一句话笔记</span>
        <textarea id="work-detail-note" maxlength="200" rows="3" placeholder="读完想说点什么？失焦即保存，最多 200 字">${escapeHtml(work.note || "")}</textarea>
      </div>
    </section>

    <section class="detail-block">
      <h4>收藏夹 <button class="quiet-button" data-action="detail-pick-collection" data-work-id="${work.id}">调整</button></h4>
      ${collectionNames.length ? `<div class="detail-tags">${collectionNames.map((name) => `<span>${icon("folderHeart", 12)}${escapeHtml(name)}</span>`).join("")}</div>` : '<p class="match-note">还没有收进任何收藏夹。</p>'}
    </section>

    <section class="detail-block">
      <h4>文件 <button class="quiet-button" data-action="detail-open-directory" data-work-id="${work.id}">${icon("folder", 16)}打开所在目录</button></h4>
      <dl class="detail-paths">
        ${detailPathRow("完整版", work.purchasedPath)}
        ${detailPathRow("预览版", work.previewPath)}
        ${showReadingRow ? `<div class="detail-path"><dt>阅读版</dt><dd><span class="detail-path-text" title="${escapeHtml(readingPath)}">${escapeHtml(readingPath)}</span><span class="detail-path-actions"><button class="quiet-button" data-action="detail-open-reading" data-work-id="${work.id}">打开阅读版</button><button class="quiet-button" data-action="detail-open-dir" data-path="${escapeHtml(readingPath)}">所在目录</button></span></dd></div>` : ""}
        ${detailPathRow("封面", work.coverPath)}
      </dl>
      <div class="detail-actions">
        <button class="quiet-button" data-action="detail-set-version" data-work-id="${work.id}" data-as-full="${work.purchasedPath ? "0" : "1"}">${icon(work.purchasedPath ? "file" : "check", 16)}${work.purchasedPath ? "设为预览版" : "设为完整版"}</button>
        <div class="detail-bind-row">
          <button class="quiet-button bind-drop-zone" id="bind-drop-zone" data-action="detail-bind-file" data-work-id="${work.id}" title="点一下选文件，或者从资源管理器把文件拖到这里 —— 都会搬进完整版文件夹、按作品名改名">${icon("folder", 16)}<span>绑定完整版</span></button>
          <button class="quiet-button bind-drop-zone" id="preview-drop-zone" data-action="detail-bind-preview" data-work-id="${work.id}" title="点一下选文件，或者把文件拖到这里 —— 都会搬进预览版文件夹、按作品名改名">${icon("image", 16)}<span>拖动到此绑定预览版</span></button>
          <button class="quiet-button bind-drop-zone" id="cover-drop-zone" data-action="detail-bind-cover" data-work-id="${work.id}" title="点一下选图片，或者把图片拖到这里 —— 有完整版就放进完整版文件夹、否则放预览版文件夹，文件名跟正文同主名">${icon("image", 16)}<span>绑定封面</span></button>
        </div>
        <button class="quiet-button" data-action="detail-toggle-images" data-work-id="${work.id}">${icon("image", 16)}${work.hasImages ? "取消带图版" : "设为带图版"}</button>
      </div>
    </section>

    <section class="detail-block">
      <h4>Pixiv</h4>
      ${work.pixivNovelId ? `<p class="detail-plain">作品 ID：${escapeHtml(work.pixivNovelId)}</p>
      <div class="detail-actions">
        <button class="quiet-button" data-action="detail-open-pixiv" data-url="${escapeHtml(pixivUrl)}">${icon("link", 16)}在浏览器里打开原页</button>
      </div>` : '<p class="match-note">这篇没有记录 Pixiv 作品 ID。</p>'}
    </section>

    ${(() => {
      // v1.3.53：格式转换 —— 只认 PDF / Word，转出来是同目录同名的 .epub
      const boundPath = String(work.purchasedPath || work.previewPath || "");
      const fileName = boundPath ? boundPath.split(/[\\/]/).pop() : "";
      const lower = boundPath.toLowerCase();
      const convertible = lower.endsWith(".pdf") || lower.endsWith(".docx");
      const note = !boundPath
        ? "这篇还没有绑定文件。"
        : convertible
          ? `当前绑定：${escapeHtml(fileName)}。转出来的 EPUB 放在同一个目录、用同一个名字，源文件原地不动。`
          : lower.endsWith(".epub")
            ? `当前绑定：${escapeHtml(fileName)} —— 已经是 EPUB，不用再转。`
            : `当前绑定：${escapeHtml(fileName)} —— 只有 PDF 和 Word（.docx）能转成 EPUB。`;
      return `<section class="detail-block">
      <h4>格式转换</h4>
      <p class="detail-plain">${note}</p>
      <div class="detail-actions">
        <button class="quiet-button" data-action="convert-work-epub" data-work-id="${work.id}" ${convertible ? "" : "disabled"}>${icon("file", 16)}转换为 EPUB</button>
      </div>
    </section>`;
    })()}

    <section class="detail-block">
      <h4>重新抓取</h4>
      ${work.pixivNovelId ? `<p class="detail-plain">从 Pixiv 重新抓取正文与配图，生成一份新的版本文件并绑定（旧的绑定文件会送进回收站）。生成期间右下角有进度。</p>
      <div class="detail-actions">
        <button class="quiet-button" data-action="detail-download" data-work-id="${work.id}" data-format="txt">${icon("file", 16)}生成 TXT 版</button>
        <button class="quiet-button" data-action="detail-download" data-work-id="${work.id}" data-format="html">${icon("file", 16)}生成 HTML 版</button>
        <button class="quiet-button" data-action="detail-download" data-work-id="${work.id}" data-format="epub">${icon("file", 16)}生成 EPUB 版</button>
        <button class="quiet-button" data-action="detail-download" data-work-id="${work.id}" data-format="pdf">${icon("file", 16)}生成 PDF 版</button>
      </div>` : '<p class="match-note">这篇没有记录 Pixiv 作品 ID，没法重新抓取。</p>'}
    </section>`;
}

/**
 * 从详情弹窗开二次弹窗（收藏夹 / 标签 / 系列）时**不关详情弹窗** ——
 * 弹窗本来就能嵌套，关掉再开只会让人找不回来。
 */
/** 「设置作者」· 文本框那条路（v1.3.17）：填的名字本地已有同名作者就直接归过去；
 * 没有就新建一位（本地按「作者名(别名)」把预览 / 完整版目录建好）再归。 */
async function assignWorkAuthorByName(workId) {
  const input = document.querySelector("#work-detail-author-input");
  const name = String(input?.value || "").trim();
  if (!name) { toast("先输入作者名", "error"); input?.focus(); return; }
  let author = (state.authors || []).find((item) => String(item.name || "").trim().toLowerCase() === name.toLowerCase());
  let created = false;
  if (!author) {
    try {
      author = await invoke("save_author", { author: { id: null, name, aliases: "", homepage: "", avatarPath: "", avatarManaged: false, notes: "", previewDir: "", purchasedDir: "", matchThreshold: 70 } });
    } catch (error) { toast(String(error), "error"); return; }
    created = true;
  }
  await assignWorkAuthor(workId, author.id, author.name || name, created);
}

/** 「设置作者」：改归之前先问一句 —— 这篇绑的是不是合集（多篇共用一个文件）。
 * 合集必须整包一起移动、一起改归，不给「只挪一篇」留口子。 */
async function assignWorkAuthor(workId, authorId, authorName, created = false) {
  let shared = null;
  try {
    shared = await invoke("work_shared_file", { workId });
  } catch (error) {
    console.log("合集探测失败，按没有合集处理:", error);
  }
  if (shared && shared.shared) {
    const others = Math.max(Number(shared.workCount || 1) - 1, 0);
    confirmAction(
      "合集作品",
      `这篇绑定的是合集文件《${shared.fileName}》，里面还有 ${others} 篇。合集必须整包一起移动、一起设置作者，不能只处理这一篇。要把这 ${shared.workCount} 篇一并移动并归到「${authorName}」名下吗？`,
      "一并移动",
      async () => { await runSetWorkAuthor(workId, authorId, true, authorName, created); },
      true,
    );
    return;
  }
  await runSetWorkAuthor(workId, authorId, false, authorName, created);
}

/** 「设置作者」的落地：调后端改归 + 搬文件，详情与当前列表一起刷新。 */
async function runSetWorkAuthor(workId, authorId, includeBundle, authorName, created) {
  try {
    const result = await invoke("set_work_author", { workId, authorId, includeBundle: Boolean(includeBundle) });
    await refreshAfterDetailChange();
    const fresh = findWork(workId);
    if (fresh) state.detailWorkSnapshot = fresh;
    else if (state.detailWorkSnapshot) {
      // 这篇可能被原列表（散篇页之类）筛掉了 —— 详情还开着，按后端回传补齐归属与路径
      state.detailWorkSnapshot = {
        ...state.detailWorkSnapshot,
        authorId: result.authorId,
        authorName: result.authorName,
        purchasedPath: result.purchasedPath,
        previewPath: result.previewPath,
        coverPath: result.coverPath,
      };
    }
    refreshDetailDom();
    const parts = [created ? `已新建作者「${authorName}」` : `已归到「${authorName}」`];
    if (Number(result.bundleWorks || 1) > 1) parts.push(`合集 ${result.bundleWorks} 篇一并移动`);
    if (result.moved) parts.push(`搬了 ${result.moved} 个文件`);
    if (result.kept) parts.push(`${result.kept} 个文件留在原处（目录没配或文件已不在）`);
    toast(parts.join("，"), "success");
  } catch (error) {
    toast(String(error), "error");
  }
}

/** 「加入已有作者」：带搜索的作者选择弹窗（散篇和当前作者不列）。
 * 打开前两道闸：busy 标志 + 弹窗根节点，避免连点叠两层。 */
async function openWorkAuthorPicker(workId) {
  if (state.authorPickerBusy) return;
  if (document.getElementById("work-author-picker")) return;
  state.authorPickerBusy = true;
  try {
    if (!state.authors.length) await refreshAuthors();
    state.authorPickerWorkId = workId;
    state.authorPickerQuery = "";
    showModal(modal("加入已有作者", `<div id="work-author-picker">${workAuthorPickerBody(workId)}</div>`, '<span class="footer-spacer"></span><button class="quiet-button" data-action="close-modal">取消</button>'));
    const search = document.querySelector("#work-author-picker-search");
    if (search) {
      search.addEventListener("input", (event) => {
        state.authorPickerQuery = event.target.value;
        refreshWorkAuthorPickerDom(workId);
      });
    }
  } finally {
    state.authorPickerBusy = false;
  }
}

function workAuthorPickerBody(workId) {
  const work = detailWork() || findWork(workId);
  const currentId = Number(work?.authorId || 0);
  const query = String(state.authorPickerQuery || "").trim();
  const list = (state.authors || []).filter((author) => !author.stray && Number(author.id) !== currentId && (!query || authorMatchesQuery(author, query)));
  return `
    <input id="work-author-picker-search" type="search" placeholder="搜作者名或别名" value="${escapeHtml(query)}" autocomplete="off">
    <div class="picker-list">${list.length
      ? list.map((author) => `<button class="picker-row" data-action="pick-author-for-work" data-author-id="${author.id}" data-work-id="${workId}"><span>${escapeHtml(author.name)}</span><small>${Number(author.workCount || 0)} 篇${author.aliases ? ` · ${escapeHtml(author.aliases)}` : ""}</small></button>`).join("")
      : '<p class="match-note">没有匹配的作者。</p>'}</div>`;
}

function refreshWorkAuthorPickerDom(workId) {
  const holder = document.querySelector("#work-author-picker");
  if (!holder) return;
  holder.innerHTML = workAuthorPickerBody(workId);
  // 重绘出来的行是新的 DOM 节点，data-action 还没绑事件 —— 忘了这句，搜索后点谁都没反应
  bindEvents();
}

async function openDetailPicker(workId) {
  state.pickerWorkId = workId;
  // 收藏夹列表平时只有进「我的收藏」页才拉；详情面板从任何页面都能开，先补齐免得弹窗里是空的
  if (!state.collections.length) await refreshCollections();
  state.pickerSelected = await invoke("work_collections", { workId });
  showModal(modal("收藏到…", `<div id="collection-picker-body">${collectionPickerBody()}</div>`, '<span class="footer-spacer"></span><button class="quiet-button" data-action="close-modal">取消</button><button class="primary-button" data-action="picker-save">确定</button>'));
}


/* ============================ 我的收藏（收藏夹） ============================ */

/**
 * 「我的收藏」页上半栏的一张收藏作者卡。
 *
 * 和收藏作品（收藏夹）**相互独立** —— 这里只认 `authors.starred`，就是一个「作者收藏」清单。
 * 特意不复用 author-card：那张卡带拖动排序手柄、四件统计和「进入」箭头，搬到这页既重，
 * 又会被拖动逻辑按 `.author-card` 抓走。
 */
/** 一张「作者收藏夹」卡（v1.2.33）—— 和作品收藏夹卡同形，点进去看夹里的作者。 */
function authorCollectionCard(collection) {
  return `
    <article class="author-collection-card" data-collection-id="${collection.id}" tabindex="0">
      <button class="author-collection-open" data-action="open-author-collection" data-collection-id="${collection.id}" title="打开「${escapeHtml(collection.name)}」">
        <div class="author-collection-cover">${collection.coverPath ? `<img src="${asset(collection.coverPath)}" alt="" loading="lazy" onerror="this.remove()">` : `<span>${icon("user", 28)}</span>`}</div>
        <div class="author-collection-copy"><h2>${escapeHtml(collection.name)}</h2><p>${collection.authorCount} 位作者</p></div>
      </button>
      <button class="work-menu" title="更多操作" data-action="author-collection-menu" data-collection-id="${collection.id}">${icon("more", 18)}</button>
    </article>`;
}

/** 收藏作者卡（作者收藏夹里的成员）：点卡进作品库，右边的 × 从**本夹**移出。 */
function favoriteAuthorCard(author, collectionId) {
  return `
    <article class="favorite-author-card" data-author-id="${author.id}" tabindex="0" title="打开「${escapeHtml(author.name)}」的作品库">
      <button class="favorite-author-open" data-action="open-author" data-author-id="${author.id}">
        ${authorAvatar(author)}
        <span class="favorite-author-copy"><strong>${escapeHtml(author.name)}</strong><small>${author.workCount} 篇作品</small></span>
      </button>
      <button class="icon-button favorite-author-remove" title="从本夹移出" aria-label="从本夹移出" data-action="remove-author-from-collection" data-author-id="${author.id}" data-collection-id="${collectionId}">${icon("x", 16)}</button>
    </article>`;
}

/** 「我的收藏」里点进一个作者收藏夹：列夹里的作者卡。 */
function renderAuthorCollectionAuthors() {
  const collection = state.activeAuthorCollection;
  const authors = state.authorCollectionAuthors;
  const cards = authors.map((author) => favoriteAuthorCard(author, collection.id)).join("");
  return renderShell(`
    <section class="topbar work-topbar">
      <div class="crumb-heading"><button class="back-button" title="返回我的收藏" data-action="back-to-collections">${icon("back", 20)}</button><div><p class="section-kicker">作者收藏夹</p><h1>${escapeHtml(collection.name)}</h1></div></div>
      <div class="topbar-actions"><span class="bookmark-status">${authors.length} 位作者</span><button class="icon-text-button" data-action="rename-author-collection" data-collection-id="${collection.id}">${icon("settings", 18)}<span>重命名</span></button><button class="quiet-button" data-action="delete-author-collection" data-collection-id="${collection.id}">删除夹子</button></div>
    </section>
    <section class="library-content">
      <div class="favorite-author-grid">${cards || '<div class="empty-state works-empty"><h2>这个作者收藏夹还是空的</h2><p>在作者库点作者卡右上角的星标「收藏到…」，把作者放进来。</p></div>'}</div>
    </section>`);
}

/**
 * 「我的收藏」页：上半「作者收藏夹」、下半「作品收藏夹」——**两套夹子相互独立**。
 *
 * 上栏用的还是 `.favorite-author-heading` 这个 class（v1.3.31 起它的**样式**和下半的
 * `.binding-bar` 长得一样了 —— 用户要求两边一致），**但别图省事把它也换成 `.binding-bar`**：
 * 有四个无头脚本（check-collections-history / check-v1232 / check-v1233 / check-author-drag）
 * 靠 `text(".binding-bar span")` 读**下半那行摘要**，上栏一套上去它们就取到错的那个了。
 */
function renderCollections() {
  if (state.activeCollection) return renderCollectionWorks();
  if (state.activeAuthorCollection) return renderAuthorCollectionAuthors();
  const total = state.collections.reduce((sum, item) => sum + item.workCount, 0);
  // v1.3.31：作者那半边也报个数（和作品那边「N 个收藏夹 · 共 M 篇作品」对齐）
  const authorTotal = state.authorCollections.reduce((sum, item) => sum + (Number(item.authorCount) || 0), 0);
  const authorCards = state.authorCollections.map((collection) => authorCollectionCard(collection)).join("");
  const cards = state.collections.map((collection) => `
    <article class="collection-card" data-collection-id="${collection.id}" tabindex="0">
      <button class="collection-open" data-action="open-collection" data-collection-id="${collection.id}" title="打开「${escapeHtml(collection.name)}」">
        <div class="collection-cover">${collection.coverPath ? `<img src="${asset(collection.coverPath)}" alt="" loading="lazy" onerror="this.remove()">` : `<span>${icon("folderHeart", 30)}</span>`}</div>
        <div class="collection-copy"><h2>${escapeHtml(collection.name)}</h2><p>${collection.workCount} 篇作品</p></div>
      </button>
      <button class="work-menu" title="更多操作" data-action="collection-menu" data-collection-id="${collection.id}">${icon("more", 18)}</button>
    </article>`).join("");
  return renderShell(`
    <section class="topbar work-topbar">
      <div><p class="section-kicker">收藏作者与作品</p><h1>我的收藏</h1></div>
      <div class="topbar-actions"><button class="quiet-button" data-action="create-author-collection">${icon("plus", 18)}<span>新建作者收藏夹</span></button><button class="primary-button" data-action="create-collection">${icon("plus", 18)}<span>新建收藏夹</span></button></div>
    </section>
    <section class="library-content">
      <div class="favorite-author-heading"><div><strong>作者收藏夹</strong><span>${state.authorCollections.length ? `${state.authorCollections.length} 个 · 共 ${authorTotal} 位作者。和下面的作品收藏夹相互独立。` : "把收藏的作者收进夹子里"}</span></div></div>
      <div class="author-collection-grid">${authorCards || `<div class="empty-state works-empty"><h2>还没有作者收藏夹</h2><p>点右上角「新建作者收藏夹」，再到作者库点作者卡上的星标「收藏到…」。</p></div>`}</div>
      <hr class="collection-separator">
      <div class="binding-bar"><div><strong>作品收藏夹</strong><span>${state.collections.length ? `${state.collections.length} 个收藏夹 · 共 ${total} 篇作品。同一篇作品可以同时放进多个夹子。` : "还没有收藏夹"}</span></div></div>
      <div class="collection-grid">${cards || `<div class="empty-state works-empty"><h2>还没有收藏夹</h2><p>点右上角「新建收藏夹」建一个，再到作品卡上点心形图标把作品放进去。</p></div>`}</div>
    </section>`);
}

function renderCollectionWorks() {
  const collection = state.activeCollection;
  const body = bodySearchContext(state.collectionQuery);
  const filtered = collapseSerialWorks(state.collectionWorks).filter(matchesReadFilter).filter(matchesAdvancedFilters);
  const works = body ? filtered.filter((work) => body.hitMap.has(work.id)) : filtered;
  // 分批渲染（v1.3.34）：正文搜索可能把整个夹子都命中
  const shownWorks = works.slice(0, shownCountFor("collectionWorks", works.length));
  const cards = shownWorks
    .map((work) => workCard(work, { showAuthor: true, series: "all", extra: bodySearchSnippet(body, work.id) }))
    .join("");
  return renderShell(`
    <section class="topbar work-topbar">
      <div class="crumb-heading"><button class="back-button" title="返回收藏夹列表" data-action="back-to-collections">${icon("back", 20)}</button><div><p class="section-kicker">收藏夹</p><h1>${escapeHtml(collection.name)}</h1></div></div>
      <div class="topbar-actions"><button class="icon-text-button" data-action="export-collection-epub" data-collection-id="${collection.id}" data-collection-name="${escapeHtml(collection.name)}" title="把这个收藏夹里的作品打成一整本 EPUB">${icon("download", 18)}<span>合成一本 EPUB</span></button><button class="icon-text-button" data-action="export-collection" data-collection-id="${collection.id}">${icon("download", 18)}<span>导出清单</span></button><button class="icon-text-button" data-action="rename-collection" data-collection-id="${collection.id}">${icon("settings", 18)}<span>重命名</span></button><button class="quiet-button" data-action="delete-collection" data-collection-id="${collection.id}">删除收藏夹</button></div>
    </section>
    <section class="library-content">
      <div class="library-tools">
        <div class="search-field-wrap"><label class="search-field"><span>${icon("search", 19)}</span><input id="collection-search" type="search" placeholder="${searchPlaceholder()}" value="${escapeHtml(state.collectionQuery)}" autocomplete="off"></label>${state.searchField === "body" ? textSearchHistoryPanel() : ""}</div>
        ${searchFieldSelect(state.searchField)}
        <div class="filter-group" role="group" aria-label="版本状态">${STATUS_FILTERS.map(([value, label]) => `<button class="filter-button ${state.status === value ? "is-active" : ""}" data-action="status" data-status="${value}">${label}</button>`).join("")}</div>
        <button class="icon-text-button images-filter ${state.imagesFilter === "has" ? "is-active" : ""}" data-action="images-only" title="只看有配图的作品（等同高级筛选里的「配图 · 有图」）">${icon("image", 17)}<span>仅看带图版</span></button>
        ${serialFilterButton(state.collectionWorks)}
        ${characterNameToggle()}
        ${filterButton()}
        <select class="sort-select" id="collection-sort" aria-label="排序"><option value="added_desc" ${state.collectionSort === "added_desc" ? "selected" : ""}>最近收藏</option><option value="date_desc" ${state.collectionSort === "date_desc" ? "selected" : ""}>日期从新到旧</option><option value="date_asc" ${state.collectionSort === "date_asc" ? "selected" : ""}>日期从旧到新</option><option value="title_asc" ${state.collectionSort === "title_asc" ? "selected" : ""}>名称 A-Z</option><option value="words_desc" ${state.collectionSort === "words_desc" ? "selected" : ""}>字数从多到少</option><option value="rating_desc" ${state.collectionSort === "rating_desc" ? "selected" : ""}>评分从高到低</option></select>
      </div>
      ${filterPanel()}
      ${bodySearchHeader(body, works.length)}
      <div class="works-grid">${cards || bodySearchEmpty(body, works.length) || (body ? "" : `<div class="empty-state works-empty"><h2>${state.collectionQuery || state.status !== "all" || state.imagesFilter !== "all" ? "没有符合条件的作品" : "这个收藏夹还是空的"}</h2><p>在任意作品卡上点心形图标，就能把它收进来。</p></div>`)}</div>
      ${loadMoreFooter("collectionWorks", shownWorks.length, works.length)}
    </section>`);
}

/* ============================ 浏览历史 ============================ */

/** 「今天 / 昨天 / N 天前 / 具体日期」——历史列表按这个分组 */
function historyDayLabel(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "更早";
  const startOfDay = (moment) => new Date(moment.getFullYear(), moment.getMonth(), moment.getDate()).getTime();
  const days = Math.round((startOfDay(new Date()) - startOfDay(date)) / 86400000);
  if (days <= 0) return "今天";
  if (days === 1) return "昨天";
  if (days < 7) return `${days} 天前`;
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function historyTimeLabel(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function renderHistory() {
  // 已经按时间倒序回来，顺序扫一遍就是分组，不用再排序
  const groups = [];
  for (const entry of state.history) {
    const label = historyDayLabel(entry.viewedAt);
    const last = groups[groups.length - 1];
    if (last && last.label === label) last.items.push(entry);
    else groups.push({ label, items: [entry] });
  }
  const body = groups.map((group) => `
    <div class="history-group">
      <h2 class="history-day">${group.label}<span>${group.items.length} 篇</span></h2>
      <div class="history-list">${group.items.map((entry) => `
        <article class="history-item" data-work-id="${entry.work.id}">
          <button class="history-thumb" data-action="open-history-work" data-work-id="${entry.work.id}" title="打开《${escapeHtml(entry.work.title)}》">${entry.work.coverPath ? `<img src="${asset(entry.work.coverPath)}" alt="" loading="lazy" onerror="this.remove()">` : `<span>${icon("image", 20)}</span>`}</button>
          <div class="history-copy">
            <button class="history-title" data-action="open-history-work" data-work-id="${entry.work.id}" title="${escapeHtml(entry.work.title)}">${escapeHtml(entry.work.title)}</button>
            <p class="history-meta">${entry.work.authorName ? `<button class="history-author" data-action="open-author" data-author-id="${entry.work.authorId}">${escapeHtml(entry.work.authorName)}</button>` : ""}<span>${historyTimeLabel(entry.viewedAt)}</span><span class="history-state ${entry.work.purchasedPath ? "is-full" : "is-preview"}">${entry.work.purchasedPath ? "完整版" : "预览版"}</span>${entry.viewCount > 1 ? `<span>看过 ${entry.viewCount} 次</span>` : ""}</p>
          </div>
          <button class="history-remove" title="从浏览历史里移除" data-action="remove-history" data-work-id="${entry.work.id}">${icon("x", 16)}</button>
        </article>`).join("")}</div>
    </div>`).join("");
  return renderShell(`
    <section class="topbar work-topbar">
      <div><p class="section-kicker">最近打开过的作品</p><h1>浏览历史</h1></div>
      <div class="topbar-actions"><button class="quiet-button" data-action="clear-history" ${state.history.length ? "" : "disabled"}>清空历史</button></div>
    </section>
    <section class="library-content">
      <div class="library-tools">
        <label class="search-field"><span>${icon("search", 19)}</span><input id="history-search" type="search" placeholder="搜索标题或标签" value="${escapeHtml(state.historyQuery)}" autocomplete="off"></label>
        ${characterNameToggle()}
      </div>
      <div class="read-only-note">打开作品或阅读版时自动记一笔，最多保留最近 500 条。不想记可以去「设置 → 6 维护与数据 → 浏览历史」关掉。</div>
      ${body || `<div class="empty-state works-empty"><h2>${state.historyQuery ? "没有匹配的记录" : "还没有浏览记录"}</h2><p>打开任意作品后，这里会按时间排出来。</p></div>`}
    </section>`);
}

/* ============================ 稍后再看（v1.2.20） ============================ */

/** 加入时间：今天/昨天带具体时刻，更早的只给日期 —— 这里没有「看过几次」的语义 */
function watchLaterTimeLabel(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const startOfDay = (moment) => new Date(moment.getFullYear(), moment.getMonth(), moment.getDate()).getTime();
  const days = Math.round((startOfDay(new Date()) - startOfDay(date)) / 86400000);
  const clock = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  if (days <= 0) return `今天 ${clock}`;
  if (days === 1) return `昨天 ${clock}`;
  if (days < 7) return `${days} 天前`;
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/**
 * 「稍后再看」清单。顶栏 + 搜索 + 作品卡网格（v1.3.36 起和【所有作品】同一套卡片），
 * **不按天分组** —— 历史那边分的是「什么时候看的」，这里只有一个加入时间，
 * 按加入顺序倒序平铺就够清楚。想区分「哪些是自己加的、哪些是打开过的」时，看两页的差别就明白了。
 */
function renderWatchLater() {
  // 卡片走统一入口，基准是作者作品库那张卡（v1.3.38）；这页只多两样：
  // 封面上的书签（在这页等于「移出」）、标签下面那行加入时间。
  const cards = state.watchLater
    .map((entry) => workCard(entry.work, {
      showAuthor: true,
      series: "all",
      extra: `<p class="watch-later-added">${watchLaterTimeLabel(entry.addedAt)}加入</p>`,
    }))
    .join("");
  return renderShell(`
    <section class="topbar work-topbar">
      <div><p class="section-kicker">存着晚点看</p><h1>稍后再看</h1></div>
      <div class="topbar-actions"><button class="quiet-button" data-action="clear-watch-later" ${state.watchLater.length ? "" : "disabled"}>清空</button></div>
    </section>
    <section class="library-content">
      <div class="library-tools">
        <label class="search-field"><span>${icon("search", 19)}</span><input id="watch-later-search" type="search" placeholder="搜索标题或标签" value="${escapeHtml(state.watchLaterQuery)}" autocomplete="off"></label>
        ${characterNameToggle()}
      </div>
      <div class="read-only-note">在作品封面上点左下角的书签按钮就能加进来，按加入时间倒序排。它和「浏览历史」是两回事 —— 历史是打开过就自动记一笔，这里是你主动标了想晚点看。</div>
      <div class="works-grid">${cards || `<div class="empty-state works-empty"><h2>${state.watchLaterQuery ? "没有匹配的作品" : "还没有要稍后再看的作品"}</h2><p>鼠标移到作品封面上，点左下角的书签按钮就收进来。</p></div>`}</div>
    </section>`);
}

/** 清空稍后再看（要二次确认，和历史那边一个口径） */
function clearWatchLater() {
  if (!state.watchLater.length) return;
  confirmAction("清空稍后再看", `确定清空全部 ${state.watchLater.length} 篇吗？这不影响作品本身。`, "清空", async () => {
    await invoke("clear_watch_later");
    state.watchLaterIds = new Set();
    await refreshWatchLater();
    render();
    toast("稍后再看已清空", "success");
  });
}

/** 卡片上的书签按钮：加入 / 移出。它只改这一个标记，不碰作品本身的任何字段。 */
async function toggleWatchLater(workId) {
  const added = state.watchLaterIds.has(workId);
  try {
    await invoke(added ? "remove_watch_later" : "add_watch_later", { workId });
  } catch (error) {
    toast(String(error), "error");
    return;
  }
  if (added) state.watchLaterIds.delete(workId);
  else state.watchLaterIds.add(workId);
  // 站在「稍后再看」页上时，条目会真的消失 / 出现，得重拉这一页；
  // 别的页面只要按钮翻面，重画一次就够，不必重查数据。
  if (state.homeView === "watchLater" && !state.activeAuthor) await refreshWatchLater();
  render();
  toast(added ? "已移出稍后再看" : "已加入稍后再看", "success");
}

/* ============================ Pixiv 收藏页（v1.2.27） ============================ */

/**
 * 从本地镜像读收藏页要显示的东西（**不联网**）。
 *
 * 「本地库有没有这篇」是后端现算的（`works.pixiv_novel_id` 精确匹配），所以每次进页面都要
 * 重读一遍 —— 用户可能刚下完一篇，把判据存下来一定会过期。
 */
async function refreshPixivBookmarks() {
  const result = await invoke("list_pixiv_bookmarks");
  state.pixivBookmarks = result?.items || [];
  state.pixivBookmarksFetchedAt = result?.fetchedAt || "";
  try {
    state.pixivAutoDownload = Boolean(await invoke("get_pixiv_auto_download"));
  } catch {
    // 老库 / 老后端没这条命令时按默认「开」走，别让收藏页打不开
  }
}

/**
 * 联网刷一遍 Pixiv 收藏。
 *
 * 封面是后端增量缓存的（本地库已经有的那篇根本不抓），所以慢的只有「第一次」——
 * 一百多张图要一张张下。`silent` 给「打开软件自动更新」用：不弹 toast、失败只写日志。
 */
async function updatePixivBookmarks({ silent = false } = {}) {
  if (state.pixivBookmarksUpdating) return;
  state.pixivBookmarksUpdating = true;
  // 先摆上「正在读取收藏列表」这一格 —— 后端第一条进度事件要等第一次请求回来才到，
  // 中间那段空窗期不能什么都不显示。
  state.pixivBookmarksProgress = { total: 0, current: 0, title: "正在读取收藏列表" };
  if (state.homeView === "pixivBookmarks" && !state.activeAuthor) render();
  try {
    await invoke("refresh_pixiv_bookmarks");
    await refreshPixivBookmarks();
    state.pixivBookmarksError = "";
    const missingCount = state.pixivBookmarks.filter((item) => !item.work).length;
    let downloaded = 0;
    let skipped = 0;
    let failed = 0;
    // 只认手动更新（silent = false）；启动时那次静默更新永远只刷列表。
    if (!silent && state.pixivAutoDownload && missingCount > 0) {
      state.pixivBookmarksProgress = { total: missingCount, current: 0, title: "准备下载新增收藏" };
      if (state.homeView === "pixivBookmarks" && !state.activeAuthor) render();
      try {
        const result = await invoke("download_missing_pixiv_bookmarks");
        downloaded = Number(result?.downloaded) || 0;
        skipped = Number(result?.skipped) || 0;
        failed = Number(result?.failed) || 0;
        // 下完再读一次，灰卡才会变成正常作品卡
        await refreshPixivBookmarks();
        state.pixivBookmarksError = "";
      } catch (error) {
        // 列表已经更新成功；下载失败单独说，不能把整轮更新判成失败
        toast(`收藏已更新，但自动下载失败：${String(error).slice(0, 160)}`, "error");
      }
    }
    if (!silent) {
      const localCount = state.pixivBookmarks.filter((item) => item.work).length;
      const downloadNote = missingCount > 0 && state.pixivAutoDownload
        ? `；自动下载：新下 ${downloaded} 篇${skipped ? `、跳过 ${skipped} 篇` : ""}${failed ? `、失败 ${failed} 篇` : ""}`
        : "";
      toast(`收藏已更新：共 ${state.pixivBookmarks.length} 篇，本地已有 ${localCount} 篇${downloadNote}`, failed ? "error" : "success");
    }
  } catch (error) {
    // 失败**必须留痕**：自动更新是静默的，不留的话用户只会看到「收藏页空着」，
    // 完全不知道刚才那轮报了错（v1.2.28 的两次真机故障就是这么被埋掉的）。
    state.pixivBookmarksError = String(error).slice(0, 200);
    if (silent) console.log("Pixiv 收藏自动更新失败:", error);
    else toast(String(error), "error");
  } finally {
    state.pixivBookmarksUpdating = false;
    state.pixivBookmarksProgress = null;
    if (state.homeView === "pixivBookmarks" && !state.activeAuthor) render();
  }
}

/**
 * 打开软件时自动更新一次收藏（用户要求：默认每次开软件更新一次）。
 * 不 await、失败吞掉 —— 它要联网，绝不能挡在启动流程里；等几秒是避开启动那几件事。
 */
function refreshPixivBookmarksOnStartup() {
  window.setTimeout(() => { updatePixivBookmarks({ silent: true }); }, 3000);
}

/**
 * 页头那条更新进度条。
 *
 * 后端推来的进度分两段：「读取收藏列表」（条数 / 总数）和「下载封面」（张数 / 待下张数）。
 * `total` 为 0 表示总数还没数出来 —— 这时画一条来回扫的不确定进度条，别硬凑个百分比。
 * 没在更新、或还没收到进度时返回空串。
 */
function bookmarkProgressHtml() {
  const progress = state.pixivBookmarksProgress;
  if (!state.pixivBookmarksUpdating || !progress) return "";
  const total = Number(progress.total) || 0;
  const current = Number(progress.current) || 0;
  const known = total > 0;
  const percent = known ? Math.min(100, Math.round((current / total) * 100)) : 0;
  const count = known ? ` ${Math.min(current, total)} / ${total}` : "";
  const aria = known
    ? `role="progressbar" aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${Math.min(current, total)}"`
    : 'role="progressbar"';
  return `
    <div class="bookmark-progress${known ? "" : " is-indeterminate"}" ${aria}>
      <div class="bookmark-progress-track"><div class="bookmark-progress-fill"${known ? ` style="width:${percent}%"` : ""}></div></div>
      <span class="bookmark-progress-text">${escapeHtml(String(progress.title || "正在更新"))}${count}</span>
    </div>`;
}

/**
 * 把后端推来的进度写进状态，并**只重画那条进度条**。
 *
 * 这里刻意不整页 `render()`：首次更新要下一百多张封面、能跑一分钟，用户期间照样能
 * 搜索 / 筛选 / 滚动，整页重画会把输入框焦点和滚动位置一起冲掉。
 */
function onPixivBookmarkProgress(payload) {
  if (!state.pixivBookmarksUpdating) return;
  state.pixivBookmarksProgress = {
    total: Number(payload?.total) || 0,
    current: Number(payload?.current) || 0,
    title: String(payload?.title || "正在更新"),
  };
  const box = document.querySelector("#bookmark-progress");
  if (box) box.innerHTML = bookmarkProgressHtml();
}

/**
 * 挂上进度事件的监听。事件是全局的、和当前在哪个页面无关：
 * 用户不在收藏页时状态照样记着，切回来第一眼就能看到当前进度。
 */
async function listenPixivBookmarkProgress() {
  try {
    await listen("pixiv-bookmark-progress", (event) => onPixivBookmarkProgress(event.payload));
  } catch (error) {
    console.log("监听收藏更新进度失败:", error);
  }
}

/** 页头上那句「上次更新」 */
function bookmarkFetchedLabel() {
  if (state.pixivBookmarksUpdating) return "正在更新收藏…";
  const value = state.pixivBookmarksFetchedAt;
  if (!value) return "还没更新过";
  return `上次更新 ${value.replace("T", " ").slice(0, 16)}`;
}

/**
 * 一张收藏卡。
 *
 * - **本地有这篇**：就是一张正常作品卡（点标题、开详情、稍后再看、加收藏夹都能用）；
 *   它在 Pixiv 那边已经删了 / 转非公开的话，meta 行上挂一枚「Pixiv 已删」。
 * - **本地没有**：灰封面只读卡 —— 只有封面、标题、作者名，没有正文、也不给任何入口
 *   （用户要的就是「只展示」）。封面靠 `is-unpurchased` 那套规则自动变灰。
 *
 * ⚠️ 灰卡的标题**不能带 `work-open` 类**：卡片上的点击是认这个类打开文件的，
 * 而它没有 `data-work-id`，点了只会弹「没找到这篇作品」。
 */
function pixivBookmarkCard(item) {
  if (item.work) {
    const work = item.work;
    return workCard(work, {
      showAuthor: true,
      series: "all",
      metaExtra: item.isMasked
        ? '<span class="bookmark-flag" title="这篇在 Pixiv 上已经删除或设为非公开了，本地库里还留着这一份。">Pixiv 已删</span>'
        : "",
    });
  }
  const cover = item.coverPath
    ? `<img src="${asset(item.coverPath)}" alt="" loading="lazy" onerror="this.closest('.work-cover')?.classList.add('is-missing');this.remove()">`
    : `<div class="cover-placeholder"><span>${icon("image", 28)}</span><small>暂无封面</small></div>`;
  // 标签、投稿日期、系列名、字符数 —— 全是那一趟收藏请求白给的，不额外发请求
  const meta = [
    item.publishDate ? `<p class="work-date">${dateLabel(item.publishDate)}</p>` : "",
    item.textCount > 0 ? `<span class="work-word-count">${wordCountLabel(item.textCount)}</span>` : "",
  ].join("");
  return `
    <article class="work-card is-read-only is-bookmark-ghost" title="本地还没有这一篇 —— 只显示封面、标题、作者名和这一趟收藏白给的标签、日期、字符数">
      <span class="stray-dot" title="本地还没有这一篇"></span>
      <div class="work-cover">${cover}
      </div>
      <div class="work-copy">
        <p class="work-author">${escapeHtml(item.userName || "未知作者")}</p>
        <div class="work-meta">${meta || '<p class="work-date">本地没有</p>'}</div>
        <h2 title="${escapeHtml(item.title)}">${escapeHtml(item.title)}</h2>
        ${item.seriesTitle ? `<p class="work-series-text">${icon("series", 13)}<span>${escapeHtml(item.seriesTitle)}${item.seriesOrder > 0 ? ` · 第 ${item.seriesOrder} 篇` : ""}</span></p>` : ""}
        ${bookmarkTags(item.tags)}
      </div>
    </article>`;
}

function renderPixivBookmarks() {
  const query = state.pixivBookmarksQuery.trim().toLowerCase();
  const items = state.pixivBookmarks.filter((item) => {
    if (state.pixivBookmarksFilter === "inLibrary" && !item.work) return false;
    if (state.pixivBookmarksFilter === "missing" && item.work) return false;
    if (!query) return true;
    const haystack = item.work
      ? `${item.work.title} ${item.work.authorName}`.toLowerCase()
      : `${item.title} ${item.userName}`.toLowerCase();
    return haystack.includes(query);
  });
  const total = state.pixivBookmarks.length;
  const localCount = state.pixivBookmarks.filter((item) => item.work).length;
  const missingCount = total - localCount;
  const cards = items.map((item) => pixivBookmarkCard(item)).join("");
  const empty = total
    ? '<div class="empty-state works-empty"><h2>没有符合条件的收藏</h2></div>'
    : `<div class="empty-state works-empty"><h2>还没有读到 Pixiv 收藏</h2><p>点右上角「更新」拉一次；读收藏需要先在设置里填好 Pixiv Cookie。</p></div>`;
  return renderShell(`
    <section class="topbar work-topbar">
      <div><p class="section-kicker">来自 Pixiv 账号的收藏</p><h1>Pixiv 收藏</h1></div>
      <div class="topbar-actions">
        <span class="bookmark-status">${bookmarkFetchedLabel()}${total ? ` · ${total} 篇，本地已有 ${localCount} 篇` : ""}</span>
        <label class="bookmark-auto-download" title="只在手动点「更新」时生效；启动时的后台更新只刷新列表">
          <input type="checkbox" id="bookmark-auto-download" ${state.pixivAutoDownload ? "checked" : ""} ${state.pixivBookmarksUpdating ? "disabled" : ""}>
          <span>更新后自动下载新增收藏</span>
        </label>
        <button class="primary-button" data-action="refresh-pixiv-bookmarks" ${state.pixivBookmarksUpdating ? "disabled" : ""}>${icon("sync", 18)}<span>${state.pixivBookmarksUpdating ? "更新中…" : "更新"}</span></button>
      </div>
    </section>
    <div id="bookmark-progress">${bookmarkProgressHtml()}</div>
    ${state.pixivBookmarksError ? `<div class="bookmark-error">上次更新没成功：${escapeHtml(state.pixivBookmarksError)}</div>` : ""}
    <section class="library-content">
      <div class="library-tools">
        <label class="search-field"><span>${icon("search", 19)}</span><input id="bookmark-search" type="search" placeholder="搜索标题或作者名" value="${escapeHtml(state.pixivBookmarksQuery)}" autocomplete="off"></label>
        <div class="filter-group" role="group" aria-label="本地库状态">${[["all", "全部"], ["inLibrary", "本地已有"], ["missing", "本地没有"]].map(([value, label]) => `<button class="filter-button ${state.pixivBookmarksFilter === value ? "is-active" : ""}" data-action="bookmark-filter" data-filter="${value}">${label}</button>`).join("")}</div>
      </div>
      <div class="read-only-note">这一页只是<strong>对照表</strong>：本地库已经有的显示成作品卡，打开来和别处一样用；本地没有的带一枚小圆点，只显示封面、标题、作者名、标签、投稿日期、系列名和字符数（都是这一趟收藏请求白给的，不会为它多发一个请求），只有点「更新」并且勾着下面那项时，才会把本地没有的收藏下载成散篇；启动时的后台更新只刷新列表。Pixiv 上已经删掉的收藏里，只有本地还留着的那几篇才列出来。每次进这一页都会重新核对一遍本地库。</div>
      <div class="works-grid">${cards || empty}</div>
    </section>`);
}

/**
 * 「散篇」页：作者还没建档的那些作品。
 *
 * 卡片直接复用「所有作品」那一套 —— 散篇作品本来就是普通作品，只是它的作者
 * 没有作者卡。所以点标题开文件、稍后再看、加收藏夹、开详情全都能用。
 */
/**
 * 散篇页当前可见的作品 —— 后端沿用作品库那一份 SQL，这里只补两种纯前端条件
 *（阅读状态、评分 / 字数）和连载折叠，跟 `renderWorks` 完全一致。
 *
 * v1.2.34 抽成一个函数：渲染、批量条的「全选本页」、批量转正都读它，
 * 免得三处各写一份筛法、选出来的和看见的对不上。
 */
function strayVisibleWorks() {
  return collapseSerialWorks(state.strayWorks).filter(matchesReadFilter).filter(matchesAdvancedFilters);
}

function renderStray() {
  const body = bodySearchContext(state.workQuery);
  const filtered = strayVisibleWorks();
  const works = body ? filtered.filter((work) => body.hitMap.has(work.id)) : filtered;
  // 和其它页只有一处不同：封面按钮组最前面多一个「散篇转正」
  const cards = works
    .map((work) => workCard(work, {
      showAuthor: true,
      selecting: state.bulkMode,
      series: "all",
      leading: `<button class="stray-promote-button" data-action="promote-stray-work" data-work-id="${work.id}" data-author-id="${work.authorId}" title="把「${escapeHtml(work.authorName || "这位作者")}」转成正式作者">${icon("star", 14)}<span>散篇作者转正</span></button>`,
      extra: bodySearchSnippet(body, work.id),
    }))
    .join("");
  const empty = state.straySummary.workCount
    ? '<div class="empty-state works-empty"><h2>没有匹配的作品</h2></div>'
    : '<div class="empty-state works-empty"><h2>散篇还是空的</h2><p>点右上角「添加散篇」，贴一个作品链接就能把它下进来。</p></div>';
  return renderShell(`
    <section class="topbar work-topbar">
      <div class="crumb-heading"><button class="back-button" title="${state.bulkMode ? "退出批量操作" : "返回作者库"}" data-action="${state.bulkMode ? "bulk-mode" : "go-home"}">${icon("back", 20)}</button><div><p class="section-kicker">作者还没建成正式作者的作品</p><h1>散篇</h1></div></div>
      <div class="topbar-actions">
        <span class="bookmark-status">${state.straySummary.workCount || 0} 篇 · ${state.straySummary.authorCount || 0} 位作者</span>
        ${state.bulkMode
          ? `<strong class="bulk-count">已选 ${state.selectedWorkIds.size} 篇</strong>`
          : `<button class="icon-text-button" data-action="import-works">${icon("plus", 18)}<span>新建作品</span></button><button class="icon-text-button" data-action="add-stray">${icon("download", 18)}<span>添加散篇</span></button><button class="icon-text-button" data-action="promote-stray-batch" title="批量转正：进选择模式，勾选 / 框选要转正的作品，再点批量条上的「转正」">${icon("star", 18)}<span>批量转正</span></button><button class="icon-text-button" data-action="bulk-mode">${icon("more", 18)}<span>批量操作</span></button>`}
      </div>
    </section>
    ${state.bulkMode ? bulkBar(works) : ""}
    <section class="library-content">
      <div class="library-tools">
        <div class="search-field-wrap"><label class="search-field"><span>${icon("search", 19)}</span><input id="work-search" type="search" placeholder="${searchPlaceholder()}" value="${escapeHtml(state.workQuery)}" autocomplete="off"></label>${state.searchField === "body" ? textSearchHistoryPanel() : ""}</div>
        ${searchFieldSelect(state.searchField)}
        <div class="filter-group" role="group" aria-label="版本状态">${STATUS_FILTERS.map(([value, label]) => `<button class="filter-button ${state.status === value ? "is-active" : ""}" data-action="status" data-status="${value}">${label}</button>`).join("")}</div>
        <button class="icon-text-button favorite-filter ${state.authorFavoritesOnly ? "is-active" : ""}" data-action="favorites-only">${icon("heart", 17)}<span>仅看收藏</span></button>
        <button class="icon-text-button favorite-filter images-filter ${state.imagesFilter === "has" ? "is-active" : ""}" data-action="images-only" title="只看有配图的作品（等同高级筛选里的「配图 · 有图」）">${icon("image", 17)}<span>仅看带图版</span></button>
        ${serialFilterButton(state.strayWorks)}
        ${filterButton()}
        ${sortSelect(state.sort, true)}
      </div>
      ${filterPanel()}
      ${bodySearchHeader(body, works.length) || '<div class="read-only-note">这里的作品是「下下来的时候，作者还没在库里」自动建档收进来的 —— 作者不占作者库的卡，作品本身和别处一样能用。想让哪位作者正式留下，点封面上的「散篇作者转正」（或右上角「批量转正」），作品会跟着他一起回到作者库里。</div>'}
      <div class="works-grid">${cards || bodySearchEmpty(body, works.length) || (body ? "" : empty)}</div>
    </section>`);
}

/**
 * 散篇转正（v1.2.33）：把散篇作者**去掉 stray 标记**、变成正式作者 —— 不是下载。
 * 转正是**作者级**的：他名下的散篇作品会一起回到作者库。
 */
/**
 * 把几位作者挪到作者库**最后**（v1.2.49）。
 *
 * 用在「新增作者」和「散篇转正」上：这两种都是"库里多了一个人"，不该往前挤；
 * 而「**收藏**作者」那条路是用户主动关注，仍然置顶（见 author-picker-save）。
 * 走的是和手动拖拽同一套 `set_author_order`，所以之后手动拖一次就按用户的顺序来。
 */
async function moveAuthorsToEnd(authorIds) {
  const ids = [...new Set((authorIds || []).map(Number).filter((id) => id > 0))];
  if (!ids.length) return;
  // 注意 `state.authors` 是**刷新前**的列表：新建 / 刚转正的作者还不在里面，
  // 所以直接"其余的照旧 + 他们在末尾"就对了
  const rest = state.authors.map((item) => item.id).filter((id) => !ids.includes(id));
  await invoke("set_author_order", { authorIds: [...rest, ...ids] });
}

async function promoteStrayAuthors(authorIds, label) {
  const ids = [...new Set((authorIds || []).map(Number).filter((id) => id > 0))];
  if (!ids.length) { toast("没有可转正的作者", "info"); return; }
  try {
    const count = await invoke("promote_stray_authors", { authorIds: ids });
    // 转正进来的作者排到作者库最后（v1.2.49 用户要求）
    await moveAuthorsToEnd(ids);
    await refreshStray();
    await refreshAuthors();
    if (state.homeView === "stray") await refreshStrayWorks();
    render();
    toast(`${label || "已转正"} ${count} 位作者`, "success");
    // 设置里开了「散篇转正时同步其所有作品」→ 复用「同步所有作者」那套，右下角有进度条
    if ((state.settings || {}).syncWorksOnStrayPromote) await syncAuthorsAfterCreate(ids);
  } catch (error) {
    toast(String(error), "error");
  }
}

/**
 * 设置里开了「新建作者时同步其所有作品」时，给刚建档（或刚转正）的作者补一次整库同步。
 * 复用「同步所有作者」那条流程 —— 进度条、终止按钮都是现成的。
 */
async function syncAuthorsAfterCreate(authorIds) {
  const ids = [...new Set((authorIds || []).map(Number).filter((id) => id > 0))];
  if (!ids.length) return;
  await refreshAuthors();
  const targets = state.authors.filter((author) => ids.includes(author.id) && (author.homepage || author.accounts > 0) && ((author.previewDir && author.purchasedDir) || author.accounts > 0));
  if (!targets.length) {
    toast("新建的作者还没有 Pixiv 主页或还没绑目录，跳过自动同步", "info");
    return;
  }
  await syncAllAuthors(targets);
}

/**
 * 「添加散篇」：贴一个 Pixiv 作品链接，把它完整下成本地的一篇散篇。
 *
 * 和收藏页那个「下载」是同一条后端链路，区别只有一个：作者 uid 不是从收藏表拿的，
 * 而是现去作品详情里反查（那个接口公开，不需要 Cookie）。
 */
function addStrayFromUrl() {
  showModal(modal("添加散篇", `
    <form id="stray-form" class="form-stack">
      <label>作品链接 <input name="url" required placeholder="https://www.pixiv.net/novel/show.php?id=…" autocomplete="off"></label>
      <p class="form-hint">贴 Pixiv 作品链接就行。作者还没在库里的话，会先把他建成本地的一位「散篇」作者（不进作者库列表、也不参与整库同步），然后把这一篇完整下下来 —— 正文、封面、配图和阅读版，和普通同步是同一套。</p>
    </form>`,
    `<button class="quiet-button" data-action="close-modal">取消</button><button class="primary-button" data-action="submit-stray">下载</button>`));
}

async function runAddStray(url) {
  // 另开一个任务的话会顶着已有的同步 —— 直接挡住，避免两套进度浮层打架
  if (state.syncTask) {
    toast("有任务正在进行，等它结束再添加散篇", "info");
    return;
  }
  state.bookmarkDownloading = true;
  // 挂上和「单作者同步」同一套的进度浮层（v1.2.91 用户要求）：
  // 后端 `add_stray_from_url` 内部就走 `pixiv_sync_impl`，那句 `pixiv-sync-progress`
  // 本来就在发，只是前端以前没接 —— 接上就有进度条了，不用改后端。
  // 脚底按钮走「隐藏进度」而不是「终止同步」：这条路没有取消键（一次 spawn_blocking 跑到底），
  // 给个终止按钮只会点了没反应。隐藏之后任务照常在后台跑完，收尾 toast 照发。
  state.syncTask = { authorId: null, label: "正在下载这一篇散篇", phase: "downloading", title: "正在准备…", total: 0, current: 0, cancelling: false, cancelAction: "hide-images-progress", cancelText: "隐藏进度" };
  render();
  const unlisten = await listen("pixiv-sync-progress", (event) => {
    const { total = 0, current = 0, title = "" } = event.payload || {};
    if (!state.syncTask) return;
    state.syncTask.phase = "downloading";
    state.syncTask.total = total;
    state.syncTask.current = current;
    if (title) state.syncTask.title = title;
    updateSyncFloater();
  });
  try {
    const result = await invoke("add_stray_from_url", { url });
    unlisten();
    state.syncTask = null;
    render();
    if (result.downloaded) toast("已下载到本地（作者归入散篇）", "success");
    else if (result.skipped) toast("本地已经有这一篇了", "info");
    else toast(result.failedNames?.[0] || "这一篇没能下下来", "error");
    await refreshAfterBookmarkDownload();
    // ⚠️ 这里**不再**按「新建作者时同步其所有作品」补同步（v1.2.88 修）。
    // 散篇建出来的是**散篇作者**，一补同步就是"整库作品全下进散篇" —— 用户 2026-10-13 报的就是这个：
    // 他只想下贴进来的那一篇，转正与否他自己决定。
    // 那个开关只管「从 Pixiv 收藏新增作者」和「手动新增作者」两条路。
  } catch (error) {
    unlisten();
    state.syncTask = null;
    render();
    toast(String(error), "error");
  } finally {
    state.bookmarkDownloading = false;
    // 收尾时若还有残留（异常路径下 state.syncTask 已经清过，这里只是兜底）就一并清掉
    if (state.syncTask) { state.syncTask = null; render(); }
  }
}

/**
 * 下完之后把各处数据对齐：收藏页（「散篇」卡 → 正常作品卡）、散篇统计、作者库、所有作品。
 * 「所有作品」只在已经加载过时才重查 —— 没进过那一页就不必白拉一次。
 */
async function refreshAfterBookmarkDownload() {
  await refreshPixivBookmarks();
  await refreshAuthors();
  await refreshStray();
  if (state.homeView === "stray") await refreshStrayWorks();
  if (state.allWorks.length) await refreshAllWorks();
  // ⚠️ 收口处必须自己重画一次（v1.2.92 修）：`refreshStrayWorks()` 只是把新数据写进
  // `state.strayWorks`，**从不 render**（这是全项目的约定）；调用方 `runAddStray` 里那句
  // render 发生在 invoke 之前，画的是旧数据。少了这一次，用户看到的就是
  // 「添加散篇后散篇库不刷新，要退出重进才看到」。
  render();
}

/** 作者库那张「散篇」卡上的计数（几篇 · 几位作者）。 */
async function refreshStray() {
  try {
    state.straySummary = (await invoke("stray_summary")) || { workCount: 0, authorCount: 0 };
  } catch (error) {
    console.log("读取散篇统计失败:", error);
    return;
  }
  // 拿到数字，作者库那张「散篇」卡才知道要不要出现 —— 启动时它总落在首屏之后，
  // 所以这里自己补一次渲染（只在作者库列表页，进到具体作者里就别打断）。
  if (state.homeView === "authors" && !state.activeAuthor) render();
}

/** 散篇页：重拉作品列表（拉全量；搜索是前端过滤，不用重查后端）。 */
async function refreshStrayWorks() {
  // 和作品库同一套筛选口径（v1.2.33）：散篇页的工具栏就是作品库那排，
  // 条件一律交给后端按同一份 SQL 规则筛，前端只负责画。
  // 「正文内容」档：列表不带搜索词（正文命中由前端按 hit 集合过滤），免得被当标题搜了
  const bodyMode = state.searchField === "body";
  state.strayWorks = (await invoke("list_stray_works", {
    query: bodyMode ? "" : state.workQuery,
    searchField: bodyMode ? "title" : state.searchField,
    status: state.status,
    favoritesOnly: state.authorFavoritesOnly,
    imagesFilter: state.imagesFilter,
    collectionId: state.collectionFilter,
    sort: state.sort,
  })) || [];
}

/**
 * 「从 Pixiv 收藏新增作者」：先数一遍有多少位可加，确认后开跑。
 *
 * 判据和后端一致 —— 作者主页 `.../users/<uid>` 对得上就算已经有，跳过。
 */
async function importBookmarkAuthors() {
  let options = null;
  try {
    options = await invoke("list_bookmark_author_options");
  } catch (error) {
    toast(String(error), "error");
    return;
  }
  if (!options || !options.length) {
    toast("收藏列表还是空的 —— 先到「Pixiv 收藏」页点一次更新", "info");
    return;
  }
  state.bookmarkAuthorOptions = options;
  // 只列「能动的」：全新作者 + 待转正的散篇（用户要求「本地库已建的不要显示」）。
  // 已经在库里的正式作者勾了也只会被跳过，白占一屏 —— 判据和 import_authors_from_bookmarks 那边一致。
  const actionable = options.filter((option) => !option.existing || option.stray);
  if (!actionable.length) {
    toast("收藏里的作者都已经建过档了", "info");
    return;
  }
  const rows = actionable.map((option) => `
    <label class="bookmark-author-row">
      <input type="checkbox" checked data-role="bookmark-author-check" value="${escapeHtml(option.userId)}">
      <span class="bookmark-author-main">
        <span class="bookmark-author-name">${escapeHtml(option.name || `pixiv-${option.userId}`)}</span>
        ${option.firstTitle ? `<span class="bookmark-author-work" title="${escapeHtml(option.firstTitle)}">${escapeHtml(option.firstTitle)}</span>` : ""}
      </span>
      <span class="bookmark-author-meta">${option.existing ? "散篇，会转正" : "新作者"} · 收藏 ${option.bookmarkCount} 篇</span>
    </label>`).join("");
  const pending = actionable.filter((option) => !option.existing).length;
  const stray = actionable.filter((option) => option.existing && option.stray).length;
  showModal(modal("从 Pixiv 收藏新增作者", `
    <p class="confirm-copy">这里有 ${actionable.length} 位可以加：${pending} 位还没有档、${stray} 位现在是散篇（会转成正式作者）。名字右边是他收藏里的第一篇作品。默认全选，勾掉不想留下的；确认后逐位去 Pixiv 取昵称和头像，右下角显示进度，随时可以终止。</p>
    <div class="bookmark-author-tools"><button class="quiet-button" data-action="bookmark-author-select-all">全选</button><button class="quiet-button" data-action="bookmark-author-select-none">取消全选</button></div>
    <div class="bookmark-author-list">${rows}</div>`,
    `<button class="quiet-button" data-action="close-modal">取消</button><button class="primary-button" data-action="submit-import-authors">开始新增</button>`));
}

/** 真正的导入流程：挂浮层 → 听 `bookmark-author-progress` → 收尾报数。 */
async function runBookmarkAuthorImport(userIds) {
  // 整库任务用 0 当取消键（和「整库补抓简介」「补齐正文插图」同一套），终止按钮才真的能叫停
  state.syncTask = { authorId: 0, cancelAuthorId: 0, cancelText: "终止新增", cancelBusyLabel: "正在终止新增", label: "正在按收藏新建作者", title: "", current: 0, total: userIds.length, cancelling: false };
  render();
  const unlisten = await listen("bookmark-author-progress", (event) => {
    const { total = 0, current = 0, title = "" } = event.payload || {};
    if (!state.syncTask) return;
    state.syncTask.total = total;
    state.syncTask.current = current;
    if (title) state.syncTask.title = title;
    updateSyncFloater();
  });
  let result;
  try {
    result = await invoke("import_authors_from_bookmarks", { userIds });
  } catch (error) {
    unlisten();
    state.syncTask = null;
    render();
    toast(String(error), "error");
    return;
  }
  unlisten();
  state.syncTask = null;
  await refreshAuthors();
  render();
  const created = Number(result?.created) || 0;
  const promoted = Number(result?.promoted) || 0;
  const skipped = Number(result?.skipped) || 0;
  const failed = Number(result?.failed) || 0;
  const failedNames = result?.failedNames || [];
  const names = failedNames.length ? `（${failedNames.slice(0, 3).join("、")}${failedNames.length > 3 ? "…" : ""}）` : "";
  const parts = [`新增 ${created} 位`];
  if (promoted) parts.push(`散篇转正 ${promoted} 位`);
  if (skipped) parts.push(`跳过已有 ${skipped} 位`);
  if (failed) parts.push(`${failed} 位没加成功${names}`);
  toast(`${result?.cancelled ? "已终止 —— " : ""}${parts.join(" · ")}`, failed ? "info" : "success");
  // 设置里开了「新建作者时同步其所有作品」→ 给这次新建 / 转正的作者各补一次整库同步
  if ((state.settings || {}).syncWorksOnNewAuthor && result?.newAuthorIds?.length) await syncAuthorsAfterCreate(result.newAuthorIds);
}

/* ============================ 收藏夹选择器 ============================ */

/** 弹窗正文单独抽出来：勾选后只换这一块，不重开弹窗（重开会把滚动位置丢掉） */
function collectionPickerBody() {
  const selected = new Set(state.pickerSelected);
  const rows = state.collections.map((collection) => `
    <button class="picker-row ${selected.has(collection.id) ? "is-selected" : ""}" data-action="picker-toggle" data-collection-id="${collection.id}">
      <span class="picker-check">${selected.has(collection.id) ? icon("check", 15) : ""}</span>
      <span class="picker-name">${escapeHtml(collection.name)}</span>
      <small>${collection.workCount} 篇</small>
    </button>`).join("");
  return `
    <div class="picker-list">${rows || '<p class="match-note">还没有收藏夹，在下面建一个。</p>'}</div>
    <div class="picker-new">
      <input id="picker-new-name" placeholder="新建收藏夹，输入名字后回车" autocomplete="off">
      <button class="quiet-button" data-action="picker-create">${icon("plus", 16)}新建</button>
    </div>`;
}

function refreshPickerDom() {
  const holder = document.querySelector("#collection-picker-body");
  if (!holder) return;
  holder.innerHTML = collectionPickerBody();
  bindEvents();
}

async function openCollectionPicker(workId) {
  state.pickerWorkId = workId;
  // 收藏夹列表平时只有进「我的收藏」页才拉；作品卡的收藏按钮在任何页面都能点，
  // 先补齐免得弹窗里是空的（批量那条路一直有这行，单篇这条漏了）。
  if (!state.collections.length) await refreshCollections();
  state.pickerSelected = await invoke("work_collections", { workId });
  // 已经收藏过的才给「取消收藏」—— 这是唯一的移除入口（卡片上那个按钮已经变成开关了）
  const pickerClear = state.pickerSelected.length
    ? '<button class="quiet-button" data-action="picker-clear">取消收藏</button>'
    : "";
  showModal(modal("收藏到…", `<div id="collection-picker-body">${collectionPickerBody()}</div>`, `<span class="footer-spacer"></span>${pickerClear}<button class="quiet-button" data-action="close-modal">取消</button><button class="primary-button" data-action="picker-save">确定</button>`));
}

/* ---------------------- 作者收藏夹选择器（v1.2.33） ---------------------- */

/** 作者版「收藏到…」正文：勾选状态只换这一块，不重开弹窗（重开会把滚动位置丢掉）。 */
function authorCollectionPickerBody() {
  const selected = new Set(state.authorPickerSelected);
  const rows = state.authorCollections.map((collection) => `
    <button class="picker-row ${selected.has(collection.id) ? "is-selected" : ""}" data-action="author-picker-toggle" data-collection-id="${collection.id}">
      <span class="picker-check">${selected.has(collection.id) ? icon("check", 15) : ""}</span>
      <span class="picker-name">${escapeHtml(collection.name)}</span>
      <small>${collection.authorCount} 位</small>
    </button>`).join("");
  return `
    <div class="picker-list">${rows || '<p class="match-note">还没有作者收藏夹，在下面建一个。</p>'}</div>
    <div class="picker-new">
      <input id="author-picker-new-name" placeholder="新建作者收藏夹，输入名字后回车" autocomplete="off">
      <button class="quiet-button" data-action="author-picker-create">${icon("plus", 16)}新建</button>
    </div>`;
}

function refreshAuthorPickerDom() {
  const holder = document.querySelector("#author-collection-picker-body");
  if (!holder) return;
  holder.innerHTML = authorCollectionPickerBody();
  bindEvents();
}

async function openAuthorPicker(authorId) {
  state.authorPickerId = authorId;
  // 夹子列表平时只有进「我的收藏」页才拉；作者卡的星标在任何页面都能点，先补齐
  await refreshAuthorCollections();
  state.authorPickerSelected = (await invoke("author_collections_of", { authorId })) || [];
  const authorPickerClear = state.authorPickerSelected.length
    ? '<button class="quiet-button" data-action="author-picker-clear">取消收藏</button>'
    : "";
  showModal(modal("收藏到…", `<div id="author-collection-picker-body">${authorCollectionPickerBody()}</div>`, `<span class="footer-spacer"></span>${authorPickerClear}<button class="quiet-button" data-action="close-modal">取消</button><button class="primary-button" data-action="author-picker-save">确定</button>`));
}

/** 新建 / 重命名收藏夹共用的「输个名字」弹窗 */
/** 新建 / 重命名夹子共用的「输个名字」弹窗。kind：work＝作品收藏夹 / author＝作者收藏夹 */
function collectionNameModal(mode, collectionId = 0, currentName = "", kind = "work") {
  const creating = mode === "create";
  const authorKind = kind === "author";
  const label = authorKind ? "作者收藏夹" : "收藏夹";
  showModal(modal(`${creating ? "新建" : "重命名"}${label}`,
    `<div class="form-stack"><label>${label}名字 <input id="collection-name-input" maxlength="24" value="${escapeHtml(currentName)}" placeholder="${authorKind ? "例如：关注的画师、小说区" : "例如：短篇向、待读、希儿系列"}" autocomplete="off"></label></div><p class="match-note">最多 24 个字，同类收藏里不能重名。</p>`,
    `<span class="footer-spacer"></span><button class="quiet-button" data-action="close-modal">取消</button><button class="primary-button" data-action="submit-collection-name" data-mode="${mode}" data-kind="${kind}" data-collection-id="${collectionId}">${creating ? "创建" : "保存"}</button>`));
  window.requestAnimationFrame(() => document.querySelector("#collection-name-input")?.focus());
}

async function submitCollectionName(mode, collectionId, kind = "work") {
  const input = document.querySelector("#collection-name-input");
  const name = (input?.value || "").trim();
  if (!name) { toast("名字不能为空", "error"); return; }
  const authorKind = kind === "author";
  const created = mode === "create"
    ? await invoke(authorKind ? "create_author_collection" : "create_collection", { name })
    : await invoke(authorKind ? "rename_author_collection" : "rename_collection", { id: Number(collectionId), name });
  closeModal();
  if (authorKind) {
    await refreshAuthorCollections();
    // 从夹子里改的名字要同步到标题上，否则顶栏还挂着旧名字
    if (state.activeAuthorCollection && state.activeAuthorCollection.id === Number(collectionId)) {
      state.activeAuthorCollection = state.authorCollections.find((item) => item.id === Number(collectionId)) || state.activeAuthorCollection;
    }
  } else {
    await refreshCollections();
    if (state.activeCollection && state.activeCollection.id === Number(collectionId)) {
      state.activeCollection = state.collections.find((item) => item.id === Number(collectionId)) || state.activeCollection;
    }
  }
  render();
  toast(mode === "create" ? `已创建「${created?.name || name}」` : "已重命名", "success");
}

function collectionMenu(collectionId) {
  const collection = state.collections.find((item) => item.id === Number(collectionId));
  if (!collection) return;
  showModal(modal(collection.name, `<div class="menu-list"><button data-action="open-collection" data-collection-id="${collection.id}">${icon("arrow", 18)}打开收藏夹</button><button data-action="rename-collection" data-collection-id="${collection.id}">${icon("settings", 18)}重命名</button><button class="menu-danger" data-action="delete-collection" data-collection-id="${collection.id}">${icon("more", 18)}删除收藏夹</button></div>`));
}

/* ---------------------------- 筛选模板的命名弹窗 ---------------------------- */

function filterViewNameModal(view = null) {
  const editing = Boolean(view);
  const summary = editing ? "" : `<p class="match-note">会把<strong>当前这套条件</strong>存下来：${escapeHtml(filterViewSummary({ payload: currentFilterPayload() }))}。它存的是条件不是作品，点开时按当时那套条件现算。</p>`;
  showModal(modal(editing ? "重命名筛选模板" : "存为筛选模板",
    `<div class="form-stack"><label>模板名字 <input id="filter-view-name-input" maxlength="30" value="${escapeHtml(view?.name || "")}" placeholder="例如：待读长篇、8 万字以上未读" autocomplete="off"></label></div>${summary}`,
    `<span class="footer-spacer"></span><button class="quiet-button" data-action="close-modal">取消</button><button class="primary-button" data-action="${editing ? "submit-filter-view-rename" : "submit-filter-view"}" data-view-id="${view?.id || 0}">${editing ? "保存" : "存下来"}</button>`));
  window.requestAnimationFrame(() => document.querySelector("#filter-view-name-input")?.focus());
}

async function submitFilterViewName() {
  const input = document.querySelector("#filter-view-name-input");
  const name = (input?.value || "").trim();
  if (!name) { toast("先给模板起个名字", "error"); input?.focus(); return; }
  try {
    const created = await invoke("save_filter_view", { name, payload: currentFilterPayload() });
    closeModal();
    state.homeView = "filterViews";
    await refreshFilterViews();
    render();
    toast(`已存下筛选模板「${created?.name || name}」`, "success");
  } catch (error) {
    toast(String(error), "error");
  }
}

async function submitFilterViewRename(viewId) {
  const input = document.querySelector("#filter-view-name-input");
  const name = (input?.value || "").trim();
  if (!name) { toast("模板名字不能为空", "error"); input?.focus(); return; }
  try {
    await invoke("rename_filter_view", { id: Number(viewId) || 0, name });
    closeModal();
    await refreshFilterViews();
    render();
    toast("筛选模板已改名", "success");
  } catch (error) {
    toast(String(error), "error");
  }
}

function deleteCollection(collectionId) {
  const collection = state.collections.find((item) => item.id === Number(collectionId));
  if (!collection) return;
  confirmAction("删除收藏夹", `确定删除「${collection.name}」吗？夹子里的 ${collection.workCount} 篇作品不会被删除，只是不再属于这个收藏夹。`, "删除", async () => {
    await invoke("delete_collection", { id: collection.id });
    if (state.activeCollection?.id === collection.id) state.activeCollection = null;
    await refreshCollections();
    if (state.activeCollection) await refreshCollectionWorks();
    render();
    toast("收藏夹已删除", "success");
  });
}

function authorCollectionMenu(collectionId) {
  const collection = state.authorCollections.find((item) => item.id === Number(collectionId));
  if (!collection) return;
  showModal(modal(collection.name, `<div class="menu-list"><button data-action="open-author-collection" data-collection-id="${collection.id}">${icon("arrow", 18)}打开作者收藏夹</button><button data-action="rename-author-collection" data-collection-id="${collection.id}">${icon("settings", 18)}重命名</button><button class="menu-danger" data-action="delete-author-collection" data-collection-id="${collection.id}">${icon("more", 18)}删除作者收藏夹</button></div>`));
}

function deleteAuthorCollection(collectionId) {
  const collection = state.authorCollections.find((item) => item.id === Number(collectionId));
  if (!collection) return;
  confirmAction("删除作者收藏夹", `确定删除「${collection.name}」吗？夹子里的 ${collection.authorCount} 位作者不会被删掉，只是不再属于这个夹子。`, "删除", async () => {
    await invoke("delete_author_collection", { id: collection.id });
    if (state.activeAuthorCollection?.id === collection.id) state.activeAuthorCollection = null;
    await refreshAuthorCollections();
    await refreshAuthors();
    render();
    toast("作者收藏夹已删除", "success");
  });
}

function clearHistory() {
  if (!state.history.length) return;
  confirmAction("清空浏览历史", `确定清空全部 ${state.history.length} 条浏览记录吗？这不影响作品本身。`, "清空", async () => {
    await invoke("clear_history");
    await refreshHistory();
    render();
    toast("浏览历史已清空", "success");
  });
}

/* ==================== 待补完整版工作台（v1.2.7） ==================== */

/** 工作台上那排「处理状态」筛选项：值 / 文案 */
const MISSING_FULL_FILTERS = [["todo", "未处理"], ["searched", "已找过·没有"], ["skipped", "不打算补"], ["all", "全部"]];

function missingFullStateLabel(work) {
  if (Number(work.needFullState || 0) === 1) return "已找过·没有";
  if (Number(work.needFullState || 0) === 2) return "不打算补";
  return "未处理";
}

/**
 * 「什么时候处理的」拆成短文案 + 精确时间（v1.2.8）。
 *
 * 标过「已找过·没有」/「不打算补」都会记下时间，卡片上给个「3 天前」就够了，
 * 精确到分放在 title 里 —— 这功能的全部意义是**过俩月翻到一篇时想得起来找没找过**。
 * 超过 30 天就不再说「N 天前」了，直接给日期，那时候「37 天前」已经不好换算了。
 */
function missingFullMarked(value) {
  if (!value) return null;
  const time = new Date(value);
  if (Number.isNaN(time.getTime())) return null;
  const pad = (number) => String(number).padStart(2, "0");
  const absolute = `${time.getFullYear()}-${pad(time.getMonth() + 1)}-${pad(time.getDate())} ${pad(time.getHours())}:${pad(time.getMinutes())}`;
  const minutes = Math.floor((Date.now() - time.getTime()) / 60000);
  if (minutes < 1) return { label: "刚刚", absolute };
  if (minutes < 60) return { label: `${minutes} 分钟前`, absolute };
  if (minutes < 1440) return { label: `${Math.floor(minutes / 60)} 小时前`, absolute };
  if (minutes < 43200) return { label: `${Math.floor(minutes / 1440)} 天前`, absolute };
  return { label: absolute, absolute };
}

/**
 * 作者头像：作者库里有头像就用那张，没有再摆首字（v1.2.8 起待补工作台也用它）。
 * `author` 允许是 undefined —— 待补工作台手上只有 `work.authorId`，要先去查作者库，
 * 真查不到（作者被删了？）就按传进来的名字摆首字，别让整块渲染挂掉。
 */
function authorAvatar(author, fallbackName = "") {
  const url = asset(author?.avatarPath || "");
  const name = author?.name || fallbackName || "未知作者";
  return `<div class="author-avatar ${url ? "has-image" : ""}">${url ? `<img src="${url}" alt="${escapeHtml(name)} 的头像">` : `<span>${escapeHtml(initials(name))}</span>`}</div>`;
}

/** 按 id 去作者库捞人。`bootstrap()` 第一步就 `await refreshAuthors()`，所以一定捞得到。 */
function authorById(authorId) {
  return state.authors.find((item) => Number(item.id) === Number(authorId)) || null;
}

/**
 * 待补完整版工作台：把「只有预览版、还没有完整版」的作品按作者摊开。
 *
 * 它存在的全部理由就一条 —— **别让同一篇被反复找一遍**。
 * 每篇可以标「已找过·没有」或「不打算补」，默认视图只看未处理的；
 * 另外，在详情里绑定完整版之后它自己就会从这儿消失（`purchased_path` 一有值就不算缺口了）。
 */
function renderMissingFull() {
  const all = state.missingFull;
  const countBy = (list, value) => list.filter((work) => Number(work.needFullState || 0) === value).length;
  const pending = countBy(all, 0);
  const activeId = state.missingFullAuthorId;
  if (activeId === null) return renderMissingFullAuthors(all, pending);

  // ——— 第二层：某位作者的待补作品 ———
  const filter = state.missingFullFilter;
  const mine = all.filter((work) => Number(work.authorId) === Number(activeId));
  const authorName = mine[0]?.authorName || "未知作者";
  const visible = missingFullVisibleWorks();
  const minePending = countBy(mine, 0);
  const counts = { todo: minePending, searched: countBy(mine, 1), skipped: countBy(mine, 2), all: mine.length };
  return renderShell(`
    <section class="topbar work-topbar">
      <div class="crumb-heading"><button class="back-button" title="返回作者列表" data-action="back-to-missing-authors">${icon("back", 20)}</button><div><p class="section-kicker">待补完整版</p><h1>${escapeHtml(authorName)}</h1></div></div>
      <div class="topbar-actions">${state.missingFullBulk ? `<strong class="bulk-count">已选 ${state.selectedWorkIds.size} 篇</strong>` : `<button class="icon-text-button" data-action="missing-bulk-enter" ${visible.length ? "" : "disabled"}>${icon("check", 18)}<span>批量标记</span></button>`}</div>
    </section>
    <section class="library-content">
      <div class="library-tools">
        <div class="filter-group" role="group" aria-label="处理状态">${MISSING_FULL_FILTERS.map(([value, label]) => `<button class="filter-button ${filter === value ? "is-active" : ""}" data-action="missing-full-filter" data-filter="${value}">${label} (${counts[value]})</button>`).join("")}</div>
        ${characterNameToggle()}
      </div>
      ${state.missingFullBulk ? missingBulkBar(visible) : ""}
      <div class="read-only-note">这位作者有 <strong>${mine.length}</strong> 篇只有预览版，其中 <strong>${minePending}</strong> 篇还没处理。标过「已找过·没有」或「不打算补」的就不会再混在待办里。${state.missingFullBulk ? "（批量标记模式：点卡片勾选，也可以按住鼠标在列表上拖框选，然后点上面的按钮一次标一批。）" : ""}</div>
      <div class="works-grid">${visible.map(missingFullCard).join("") || `<div class="empty-state works-empty"><div class="empty-icon">${icon("archive", 26)}</div><h2>这个状态下没有作品</h2><p>切到上面别的状态看看。</p></div>`}</div>
    </section>`);
}

/**
 * 「待补完整版」第一层：按作者摊开。作品动辄上百篇、作者却只有几十位，
 * 先看作者一眼就知道该去补谁，直接铺作品列表会淹掉重点（v1.2.8 用户要求）。
 */
function renderMissingFullAuthors(all, pending) {
  const grouped = new Map();
  all.forEach((work) => {
    const key = Number(work.authorId) || 0;
    if (!grouped.has(key)) grouped.set(key, { id: key, name: work.authorName || "未知作者", total: 0, todo: 0 });
    const group = grouped.get(key);
    group.total += 1;
    if (Number(work.needFullState || 0) === 0) group.todo += 1;
  });
  // 待办多的排前面；一样多就按缺口总数，再按名字 —— 打开就该先看到最该动手的那位
  const authors = [...grouped.values()].sort((left, right) => right.todo - left.todo || right.total - left.total || left.name.localeCompare(right.name));
  const cards = authors
    .map(
      (author) => `
    <article class="missing-author-card" data-action="open-missing-author" data-author-id="${author.id}" tabindex="0">
      <div class="author-avatar-wrap">${authorAvatar(authorById(author.id), author.name)}</div>
      <div class="author-card-body">
        <div class="author-card-title-row"><h2 title="${escapeHtml(author.name)}">${escapeHtml(author.name)}</h2></div>
        <p class="missing-author-note">缺口 <strong>${author.total}</strong> 篇 · 未处理 <strong>${author.todo}</strong> 篇</p>
      </div>
      <span class="card-enter">${icon("arrow", 17)}</span>
    </article>`,
    )
    .join("");
  return renderShell(`
    <section class="topbar work-topbar">
      <div><p class="section-kicker">收藏体检</p><h1>待补完整版</h1></div>
    </section>
    <section class="library-content">
      <div class="read-only-note">这里列的是「只有预览版、还没有完整版」的作品所对应的作者：共 <strong>${authors.length}</strong> 位、缺 <strong>${all.length}</strong> 篇，其中 <strong>${pending}</strong> 篇还没处理。点作者进去看具体是哪些作品，标过「已找过·没有」或「不打算补」的就不会再混在待办里。</div>
      <div class="author-grid">${cards || `<div class="empty-state works-empty"><div class="empty-icon">${icon("archive", 26)}</div><h2>没有缺完整版的作品</h2><p>库里每一篇都绑好完整版了。</p></div>`}</div>
    </section>`);
}

/** 工作台上的一张卡：和普通作品卡一样，只是下面多了「标记」那一行 */
function missingFullCard(work) {
  const value = Number(work.needFullState || 0);
  const mark = (state_, label) => `<button class="chip-button" data-action="mark-missing-full" data-work-id="${work.id}" data-state="${state_}">${label}</button>`;
  const marked = missingFullMarked(work.needFullMarkedAt);
  // 「标记」那一行挂在标签下面；批量标记模式下封面右下角换成勾选框（同一套 selection-badge）
  const markRow = `<div class="missing-mark"><span class="missing-state">${missingFullStateLabel(work)}</span>${marked ? `<span class="missing-time" title="${escapeHtml(marked.absolute)}">${escapeHtml(marked.label)}处理</span>` : ""}${value === 0 ? `${mark(1, "已找过·没有")}${mark(2, "不打算补")}` : `<button class="chip-button" data-action="mark-missing-full" data-work-id="${work.id}" data-state="0">恢复未处理</button>`}</div>`;
  return workCard(work, {
    showAuthor: true,
    selecting: state.missingFullBulk,
    selectAction: "missing-toggle-select",
    extra: markRow,
  });
}

/**
 * 待补工作台第二层当前**看得见**的那些作品（按作者 + 状态档筛过）。
 * 「全选本页」和批量标记后的收尾判断都走它，免得两处各写一份筛法。
 */
function missingFullVisibleWorks() {
  const activeId = state.missingFullAuthorId;
  if (activeId === null) return [];
  const filter = state.missingFullFilter;
  return state.missingFull
    .filter((work) => Number(work.authorId) === Number(activeId))
    .filter((work) => {
      if (filter === "all") return true;
      if (filter === "todo") return Number(work.needFullState || 0) === 0;
      if (filter === "searched") return Number(work.needFullState || 0) === 1;
      return Number(work.needFullState || 0) === 2;
    });
}

/**
 * 待补工作台第二层顶上的「批量标记」条（v1.2.9）。
 *
 * 真实用法是「这个作者的合集我找到了 → 他名下这二十篇一并标掉」，
 * 一篇篇点两个按钮就是四十次点击。勾选走的还是 `state.selectedWorkIds`。
 */
function missingBulkBar(works) {
  const count = state.selectedWorkIds.size;
  const disabled = count ? "" : "disabled";
  const allSelected = works.length > 0 && works.every((work) => state.selectedWorkIds.has(work.id));
  return `<section class="bulk-bar" aria-label="批量标记待补状态">
      <div class="bulk-bar-group is-lead">
        <strong class="bulk-count">已选 ${count} 篇</strong>
        <button class="quiet-button" data-action="missing-select-all" ${works.length ? "" : "disabled"}>${allSelected ? "取消全选" : "全选本页"}</button>
        <button class="quiet-button" data-action="missing-bulk-exit">退出批量</button>
      </div>
      <div class="bulk-bar-group"><span class="bulk-bar-label">处理状态</span><button class="bulk-button" data-action="missing-bulk-mark" data-state="1" ${disabled}>已找过·没有</button><button class="bulk-button" data-action="missing-bulk-mark" data-state="2" ${disabled}>不打算补</button><button class="bulk-button" data-action="missing-bulk-mark" data-state="0" ${disabled}>恢复未处理</button></div>
    </section>`;
}

function renderSeriesWorkCards(works) {
  // 系列视图和其它页的差别只有标题前那个序号
  return works
    .map((work, index) => workCard(work, { indexPrefix: `<span class="work-index">${work.seriesOrder || index + 1}.</span>` }))
    .join("");
}

/**
 * 系列缺哪几号（v1.2.9）。
 *
 * 只算序号 ≥ 1 的：序号 0 是「还没排进系列」，不是「第 0 篇」。
 * 序号唯一是 set_work_series 那边保证的（占位会被拒），所以这里只找空号、不查重。
 * 后端 `list_series` 也算了一份（`gapOrders`），那是给总览卡片用的 ——
 * 这一层手里有全部作品，就地算更省一次请求。
 */
function missingSeriesOrders(works) {
  const present = new Set(
    works.map((work) => Number(work.seriesOrder) || 0).filter((order) => order > 0),
  );
  if (!present.size) return [];
  const max = Math.max(...present);
  const missing = [];
  for (let order = 1; order <= max; order += 1) {
    if (!present.has(order)) missing.push(order);
  }
  return missing;
}

/** 「缺第 3、7 篇」那种一句人话；序号多了就折成「第 3 篇 等 6 处」 */
function seriesGapLabel(orders) {
  if (!orders.length) return "";
  if (orders.length > 3) {
    return `缺第 ${orders[0]} 篇 等 ${orders.length} 处`;
  }
  return `缺第 ${orders.join("、")} 篇`;
}

/**
 * 系列进度：「已读」和「在读」都算**读过**。
 *
 * 外部阅读器读完不会回调，打开一篇只会把它标成「在读」；如果只数「已读」，
 * 进度就永远停在 0（用户报的正是「这个已读一直是零」）。
 * 口径含「在读」之后，点一次「继续读」进度就 +1，不用再手动补标。
 */
function seriesReadCount(works) {
  return works.filter((work) => Number(work.readState || 0) > 0).length;
}

function renderSeriesView() {
  const author = state.activeAuthor;
  if (state.seriesView.kind === "detail") {
    const readCount = seriesReadCount(state.seriesItems);
    const total = state.seriesItems.length;
    // 「继续读」找的是完全没碰过的第一篇（readState = 0），读过的就不再回头
    const nextUnread = state.seriesItems.find((work) => Number(work.readState || 0) === 0);
    const gaps = missingSeriesOrders(state.seriesItems);
    return renderShell(`
      <section class="topbar work-topbar">
        <div class="crumb-heading"><button class="back-button" title="返回系列作品" data-action="close-series-view">${icon("back", 20)}</button><div><p class="section-kicker">系列作品</p><h1>${escapeHtml(state.seriesView.title)}</h1></div></div>
        <div class="topbar-actions">
          <span class="series-progress" title="系列里读过的篇数（已读 + 在读都算）">读过 ${readCount} / ${total}</span>
          ${gaps.length ? `<span class="series-gap" title="按序号算出来缺的篇目：第 ${gaps.join("、")} 篇">${icon("info", 15)}<span>${seriesGapLabel(gaps)}</span></span>` : ""}
          <button class="icon-text-button" data-action="read-series-anthology" data-series-id="${escapeHtml(state.seriesView.id)}" data-series-title="${escapeHtml(state.seriesView.title)}" title="把这个系列合成一本 EPUB 直接打开，存进作者的「合集」文件夹、文件名带系列序号（如「${escapeHtml(state.seriesView.title)}(1-10)」）；素材没变就直接打开上次那本">${icon("bookText", 18)}<span>合成为一本并阅读</span></button>
          <button class="icon-text-button bind-drop-zone" id="bundle-drop-zone" data-action="bind-series-bundle" title="有些文件是整个系列合成一本的：从资源管理器把文件拖到这里（或者点一下选文件），再把本系列的作品勾进这个合集 —— 文件会搬进完整版目录、按「系列名(篇范围)」命名">${icon("archive", 18)}<span>拖动绑定合集文件</span></button>
          <button class="primary-button" data-action="series-continue" title="${nextUnread ? `接着打开：${escapeHtml(nextUnread.title)}` : "这个系列都读过了"}" ${nextUnread ? "" : "disabled"}>${icon("arrow", 18)}<span>${readCount ? "继续读" : "从头读"}</span></button>
        </div>
      </section>
      <section class="library-content"><div class="works-grid">${renderSeriesWorkCards(state.seriesItems) || '<div class="empty-state works-empty"><h2>该系列没有作品</h2></div>'}</div></section>`);
  }
  // 只搜系列名（v1.2.70 用户要求）
  const needle = state.seriesQuery.trim().toLowerCase();
  const visibleSeries = needle
    ? state.seriesItems.filter((series) => String(series.title || "").toLowerCase().includes(needle))
    : state.seriesItems;
  const cards = visibleSeries.map((series) => `<article class="series-card" data-action="open-series-card" data-series-id="${escapeHtml(series.id)}" data-series-title="${escapeHtml(series.title)}" tabindex="0">${series.coverPath ? `<img src="${asset(series.coverPath)}" alt="${escapeHtml(series.title)} 的封面">` : `<div class="series-card-placeholder">${icon("series", 30)}</div>`}<div class="series-card-copy"><h2>${escapeHtml(series.title)}</h2><p><strong>${series.workCount}</strong> 部作品 · 完整版 ${series.purchasedCount} · 预览版 ${series.previewCount}</p>${series.readCount ? `<p class="series-read">读过 ${series.readCount} / ${series.workCount}</p>` : ""}${(series.gapOrders || []).length ? `<p class="series-gap-line">${icon("info", 13)}<span>${seriesGapLabel(series.gapOrders)}</span></p>` : ""}</div></article>`).join("");
  return renderShell(`
    <section class="topbar work-topbar"><div class="crumb-heading"><button class="back-button" title="返回作品库" data-action="close-series-view">${icon("back", 20)}</button><div class="series-head"><p class="section-kicker">作者作品库</p><h1>系列作品</h1></div>
      <div class="series-search-box">${icon("search", 15)}<input id="series-search" type="search" placeholder="搜索系列名" value="${escapeHtml(state.seriesQuery)}" autocomplete="off"></div>
      <button class="icon-text-button" data-action="create-series" title="新建一个空系列，之后再把作品放进来；同一作者下不能重名">${icon("plus", 18)}<span>新建系列</span></button>
      <button class="icon-text-button" data-action="match-series-bundle" title="按系列名去「完整版自动匹配文件夹」里找文件，找到后弹窗勾选这个文件里含哪几篇">${icon("sync", 18)}<span>合集自动匹配</span></button></div></section>
    <section class="library-content"><div class="series-grid">${cards || '<div class="empty-state works-empty"><div class="empty-icon">' + icon("series", 26) + '</div><h2>还没有系列作品</h2><p>同步到的系列作品会显示在这里。</p></div>'}</div></section>`);
}

/**
 * 拉一份「合集」索引（v1.2.68）：**两篇以上共用同一个完整版文件**的分组。
 * 判据就是路径相同（绑定时写下的），前端据此挂徽标、算篇范围。
 */
async function loadBundleIndex() {
  const index = new Map();
  try {
    const groups = await invoke("list_bundles");
    for (const group of groups || []) {
      const members = group.members || [];
      const orders = members.map((item) => Number(item.seriesOrder) || 0).filter((value) => value > 0);
      const label = orders.length ? `含${members[0].seriesTitle || "本系列"}第 ${compressOrdersForLabel(orders)} 篇` : `含 ${members.length} 篇`;
      for (const member of members) {
        index.set(Number(member.workId), { count: members.length, label });
      }
    }
  } catch (error) {
    // 拉不到就不挂徽标，不影响别的
  }
  state.bundleIndex = index;
}

/** 把系列序号压成范围写法（跟后端 compress_series_orders 一个规矩）：连续 a-b、断开用逗号 */
function compressOrdersForLabel(orders) {
  const list = [...new Set(orders)].sort((left, right) => left - right);
  const parts = [];
  let index = 0;
  while (index < list.length) {
    const start = list[index];
    let end = start;
    while (index + 1 < list.length && list[index + 1] === end + 1) {
      index += 1;
      end = list[index];
    }
    parts.push(start === end ? `${start}` : `${start}-${end}`);
    index += 1;
  }
  return parts.join(",");
}

/** 卡片上的「合集」徽标（v1.2.68）：鼠标悬停说清这个文件含哪几篇 */
function workBundleBadge(work) {
  const info = state.bundleIndex.get(Number(work.id));
  if (!info) return "";
  return `<span class="work-bundle-badge" title="${escapeHtml(info.label)}（这个文件里装着 ${info.count} 篇作品）">${icon("archive", 12)}<span>合集</span></span>`;
}

/**
 * 卡片标题上方的评分行（v1.2.68 用户要求）：**只显示星星**，未评分就是空心星。
 * 点星星直接改评分 —— 后端会顺手把这篇标成已读（能打分说明看过了）。
 */
function workCardStars(work) {
  const rating = Number(work.rating) || 0;
  const stars = [1, 2, 3, 4, 5]
    .map((value) => `<button class="card-star ${value <= rating ? "is-on" : ""}" title="给 ${value} 星" data-action="card-rate" data-work-id="${work.id}" data-rating="${value}">${icon(value <= rating ? "starFilled" : "star", 14)}</button>`)
    .join("");
  // 「已读」按钮跟着评分走（v1.2.69 用户要求：放在评分右边）；
  // 「合集」徽标再往右（v1.2.70 用户要求）
  return `<div class="work-card-stars" title="${rating ? `当前 ${rating} 星` : "还没评分，点星星打分（打分会自动标已读）"}">${stars}${workReadDot(work)}${workBundleBadge(work)}</div>`;
}

/** 点卡片上的星星改评分（v1.2.68）。点当前星级 = 清除（跟详情里的规矩一致）。 */
async function setCardRating(workId, value) {
  const work = findWork(workId);
  const current = Number(work?.rating) || 0;
  const next = current === value ? 0 : value;
  try {
    await invoke("set_work_meta", { workId, readState: null, rating: next, note: null });
    // v1.3.43：评分 > 0 后端会标已读并移出稍后再看；本页立即重查，不能等切页才刷新
    if (next > 0 && state.homeView === "watchLater" && !state.activeAuthor) {
      await refreshWatchLater();
      render();
      toast(`已评 ${next} 星，并移出稍后再看`, "success");
      return;
    }
    // 后端在评分 > 0 时会顺手标已读，本地这份也得跟上，不然卡片上的状态点还是旧的
    if (work) {
      work.rating = next;
      if (next > 0) {
        work.readState = 2;
        work.isNew = 0;
      }
    }
    render();
  } catch (error) {
    toast(String(error), "error");
  }
}

/**
 * 「绑定为合集」（v1.2.67 用户规格）：有些文件是整个系列合成一本的。
 *
 * 先选文件，再列本系列的作品让你勾（默认全勾）；确认后交给后端 —— 文件搬进完整版目录、
 * 按「**系列名(篇范围)**」命名（连续 `A(1-5)`、断开 `A(1-3,6-9)`），选中的作品都指向它。
 * 字数这块：搬家后会被标成待补算，后台补算时这几篇读的是**同一个文件**，所以每篇
 * 显示的都是**整本的字数**（用户 2026-10-13 明确要的口径）；磁盘占用则按路径去重。
 */
/**
 * 「合集自动匹配」（v1.2.74 用户澄清）：用的是**这位作者的每一个系列名**，各去
 * 「完整版自动匹配文件夹」里找一遍。
 *
 * 系列列表页没有"当前系列"，所以不能按单个系列名找（上一版就是这么错的）。
 * 流程：列**找到了文件的**系列让你选一个 ⇒ 自动进那个系列的详情页 ⇒ 弹勾选篇数的窗。
 */
async function matchSeriesBundle() {
  const author = state.activeAuthor;
  if (!author) {
    toast("先进入某位作者的系列作品页", "info");
    return;
  }
  let matches = [];
  try {
    matches = await invoke("match_author_series", { author: Number(author.id) });
  } catch (error) {
    toast(String(error), "error");
    return;
  }
  const hit = (matches || []).filter((item) => (item.files || []).length);
  if (!hit.length) {
    toast("这位作者的系列里，没有哪个名字能在「完整版自动匹配文件夹」里找到对应文件", "info");
    return;
  }
  // 一个候选一行（v1.2.76）：一个系列匹配到多个文件时全都列出来，直接选到具体那一个，
  // 不再由程序替用户挑"第一个"。每行记下「系列 + 文件」的配对，按行号认。
  const pairs = [];
  for (const item of hit) {
    for (const file of item.files) {
      pairs.push({ seriesId: String(item.seriesId), seriesTitle: item.seriesTitle, workCount: item.workCount, purchasedCount: item.purchasedCount, file });
    }
  }
  if (!pairs.length) {
    toast("没有可用的候选文件", "info");
    return;
  }
  state.seriesMatchPairs = pairs;
  const rows = pairs.map((pair, index) => {
    const name = String(pair.file).split(/[\\/]/).pop();
    // 左边那个「4/5」= 这个系列的完整版篇数 / 总篇数（v1.2.80 用户要求）
    const ratio = `${pair.purchasedCount || 0}/${pair.workCount || 0}`;
    return `<label class="bundle-row"><input type="radio" name="series-pick" value="${index}"${index === 0 ? " checked" : ""}><span class="bundle-count-badge" title="这个系列：完整版 ${pair.purchasedCount || 0} 篇 / 共 ${pair.workCount || 0} 篇">${ratio}</span><span class="bundle-order" title="${escapeHtml(pair.seriesTitle)}">${escapeHtml(pair.seriesTitle)}</span><span class="bundle-title" title="${escapeHtml(pair.file)}">${escapeHtml(name)}</span></label>`;
  }).join("");
  showModal(modal(`自动匹配 · ${pairs.length} 个候选文件`,
    `<p class="read-only-note">按设置里的「关联相似度」在「完整版自动匹配文件夹」里匹配出来的 —— 选一个（最左是「完整版 / 总篇数」、中间系列名、右边文件名），下一步再勾这个文件里含哪几篇。</p>
     <div class="bundle-list">${rows}</div>`,
    `<span class="footer-spacer"></span><button class="quiet-button" data-action="close-modal">取消</button><button class="primary-button" data-action="pick-series-match">下一步</button>`,
    "is-wide"));
}

/** 「合集自动匹配」选定候选之后：先把系列详情打开，再弹勾选篇数的窗（v1.2.74；v1.2.76 改成按行选） */
async function confirmSeriesMatch() {
  const picked = document.querySelector('input[name="series-pick"]:checked');
  if (!picked) {
    toast("先选一个候选文件", "info");
    return;
  }
  const pair = (state.seriesMatchPairs || [])[Number(picked.value)];
  if (!pair) {
    toast("这个候选已经失效，请重新点一次「合集自动匹配」", "error");
    return;
  }
  const series = (state.seriesItems || []).find((item) => String(item.id) === pair.seriesId);
  closeModal();
  try {
    // returnTo 传 "overview"：这个详情是从「系列作品」列表进来的，返回就该回那张列表，
    // 而不是作者作品库（v1.2.77 修）。`closeSeriesView()` 认这个值。
    await openSeriesDetail(pair.seriesId, series ? series.title : pair.seriesTitle, "overview");
    render();
    await startSeriesBundle(pair.file);
  } catch (error) {
    toast(String(error), "error");
  }
}

async function bindSeriesBundle() {
  const view = state.seriesView;
  const works = state.seriesItems || [];
  if (!view || !works.length) {
    toast("这个系列还没有作品", "info");
    return;
  }
  const path = await open({
    multiple: false,
    filters: [{ name: "文本 / 电子书", extensions: ["txt", "md", "html", "htm", "epub", "mobi", "azw3", "pdf", "docx", "doc"] }],
  });
  if (!path) return;
  await startSeriesBundle(path);
}

/** 合集绑定的第二步（v1.2.68 抽出来）：拿着文件路径弹勾选窗。点击选文件和拖放都走这里。 */
async function startSeriesBundle(path) {
  const view = state.seriesView;
  const works = state.seriesItems || [];
  if (!view || !works.length) {
    toast("先进入某个系列的详情页，再拖合集文件进来", "info");
    return;
  }
  state.pendingBundlePath = path;
  const rows = works.map((work) => {
    const order = Number(work.seriesOrder) > 0 ? `第 ${work.seriesOrder} 篇` : "未排号";
    return `<label class="bundle-row"><input type="checkbox" name="bundle-work" value="${work.id}" checked><span class="bundle-order">${order}</span><span class="bundle-title">${escapeHtml(work.title)}</span></label>`;
  }).join("");
  showModal(modal("绑定为合集",
    `<div class="bundle-toolbar"><button class="quiet-button" data-action="bundle-select-all">全选</button><button class="quiet-button" data-action="bundle-select-none">全不选</button><span class="bundle-count" id="bundle-count">已选 ${works.length} 篇</span></div>
     <div class="bundle-list">${rows}</div>`,
    `<span class="footer-spacer"></span><button class="quiet-button" data-action="close-modal">取消</button><button class="primary-button" data-action="confirm-series-bundle">确认绑定</button>`,
    "is-wide"));
  // 勾选变化时更新「已选 N 篇」（v1.2.69）
  document.querySelectorAll('input[name="bundle-work"]').forEach((box) => box.addEventListener("change", refreshBundleCount));
  refreshBundleCount();
}

/** 合集弹窗里的全选 / 全不选（v1.2.69），顺带更新计数 */
function toggleBundleSelection(checked) {
  const boxes = [...document.querySelectorAll('input[name="bundle-work"]')];
  boxes.forEach((box) => { box.checked = checked; });
  const count = document.getElementById("bundle-count");
  if (count) count.textContent = `已选 ${checked ? boxes.length : 0} 篇`;
}

/** 勾选变化时更新计数（弹窗里挂在 change 上） */
function refreshBundleCount() {
  const boxes = [...document.querySelectorAll('input[name="bundle-work"]')];
  const count = document.getElementById("bundle-count");
  if (count) count.textContent = `已选 ${boxes.filter((box) => box.checked).length} 篇`;
}

async function confirmSeriesBundle() {
  const path = state.pendingBundlePath;
  const ids = [...document.querySelectorAll('input[name="bundle-work"]:checked')]
    .map((box) => Number(box.value))
    .filter(Boolean);
  if (!ids.length) {
    toast("至少勾一篇", "info");
    return;
  }
  if (!path) {
    toast("没有拿到文件路径，请重新选一次", "error");
    return;
  }
  try {
    const target = await invoke("bind_series_bundle", { workIds: ids, path });
    state.pendingBundlePath = "";
    closeModal();
    // 重拉合集索引（v1.2.69 修）：不然刚绑完的这几篇身上看不到「合集」徽标
    await loadBundleIndex();
    await refreshVisibleList();
    await openSeriesDetail(state.seriesView.id, state.seriesView.title, state.seriesView.returnTo);
    render();
    toast(`已把这 ${ids.length} 篇绑到合集：${String(target).split(/[\\/]/).pop()}`, "success");
  } catch (error) {
    toast(`绑定失败：${error}`, "error");
  }
}

/**
 * 系列连续读：接着打开这个系列里第一篇完全没碰过的作品（`read_state = 0`）。
 *
 * 打开之后把系列数据重拉一遍 —— `open_work` 会顺手把那篇标成「在读」，
 * 而「读过」的口径含「在读」，所以重画后进度 +1、按钮指向的「下一篇」也自动往前挪一格。
 * 系列里没有 `read_state = 0` 的篇时按钮是 disabled 的，这里再兜一次底。
 */
async function continueSeriesReading() {
  const view = state.seriesView;
  if (!view) return;
  const next = state.seriesItems.find((work) => Number(work.readState || 0) === 0);
  if (!next) {
    toast("这个系列已经全部读过了", "info");
    return;
  }
  const position = next.seriesOrder || state.seriesItems.indexOf(next) + 1;
  try {
    await invoke("open_work", { workId: next.id });
    await openSeriesDetail(view.id, view.title, view.returnTo);
    toast(`接着读第 ${position} 篇`, "info");
  } catch (error) {
    toast(String(error), "error");
  }
}

function renderEmptyWorks() {
  return `<div class="empty-state works-empty"><div class="empty-icon">${icon("image", 26)}</div><h2>没有符合条件的作品</h2><p>新建作品，或调整当前的搜索与筛选条件。</p><button class="primary-button" data-action="import-works">${icon("plus", 18)}<span>新建作品</span></button></div>`;
}

function modal(title, body, footer = "", variantClass = "") {
  return `<div class="modal-layer" role="presentation"><section class="modal ${variantClass}" role="dialog" aria-modal="true" aria-label="${escapeHtml(title)}"><header><h2>${escapeHtml(title)}</h2><button class="icon-button" data-action="close-modal" title="关闭">×</button></header><div class="modal-body">${body}</div>${footer ? `<footer class="modal-footer">${footer}</footer>` : ""}</section></div>`;
}

function showModal(markup) {
  document.body.insertAdjacentHTML("beforeend", markup);
  const layers = document.querySelectorAll(".modal-layer");
  const layer = layers[layers.length - 1];
  // 点遮罩关闭：配合 closeModal 只关最上层，嵌套弹窗不会互相顶掉
  layer?.addEventListener("click", (event) => { if (event.target.classList.contains("modal-layer")) closeModal(); });
  bindEvents();
}

function closeModal() {
  // 设置面板是自动保存的：趁表单还在 DOM 里，把还压在防抖里的改动先收下来写掉，关上不丢
  const settingsForm = document.querySelector("#settings-form");
  // v1.3.9：文本类输入框在编辑期间不保存（只标 settingsDirty）——直接关窗也要把攒着的改动收下来
  if (settingsForm && (state.settingsSaveTimer || state.settingsDirty)) {
    window.clearTimeout(state.settingsSaveTimer);
    state.settingsSaveTimer = 0;
    try {
      const values = collectSettings(settingsForm);
      state.settingsDirty = false;
      invoke("save_app_settings", { settings: values })
        .then(() => { state.searchSites = values.searchSites; state.settings = { ...state.settings, ...values }; })
        .catch((error) => toast(`设置没保存：${error}`, "error"));
    } catch (error) {
      // 输入到一半就关了窗，值本身不合法 —— 说一声，别让人以为存上了
      toast(`设置没保存：${error}`, "error");
    }
  }
  // 只关最上面那层：设置弹窗里再开确认框时，不能把设置一起关掉
  const layers = document.querySelectorAll(".modal-layer");
  const synonymPanelOpen = layers.length === 1 && Boolean(document.querySelector("#synonym-panel"));
  const synonymQuery = state.textSearchQuery;
  const synonymRescanWanted = synonymPanelOpen && state.searchField === "body" && Boolean(synonymQuery) && state.homeView === "allWorks" && !state.activeAuthor;
  layers[layers.length - 1]?.remove();
  state.pendingConfirmation = null;
  state.pendingMatch = null;
  // 同义词面板（v1.3.39）：词条是即时保存的，等保存链走完再决定要不要按新词库重扫 ——
  // 否则刚改完就关面板，拿到的还是旧词库。没停正文搜索结果就只重绘一下，更新按钮上的组数/开关点。
  if (synonymPanelOpen) {
    synonymSaveChain.then(() => {
      if (synonymRescanWanted && state.synonymsSearchStale) {
        state.synonymsSearchStale = false;
        runBodySearchInPlace(synonymQuery);
      } else if (state.homeView === "allWorks" && !state.activeAuthor) {
        render();
      }
    });
  }
}

/** 匹配方式选择弹窗：真正要执行的动作先存进 state.pendingMatch，用户选完模式再执行。 */
function pickMatchMode(intent, title, note) {
  state.pendingMatch = intent;
  showModal(modal(title,
    `<p class="match-note">${note}</p>
     <div class="mode-choice">
       <button class="mode-choice-card" data-action="pick-match-mode" data-mode="character">
         <strong>匹配角色</strong>
         <span>从文件名里抽取角色名，和作品标题里的角色名取交集。适合"文件名只有作者名＋角色名、标题对不上"的情况。命中即列为候选，不卡相似度阈值。</span>
       </button>
       <button class="mode-choice-card" data-action="pick-match-mode" data-mode="title">
         <strong>匹配标题</strong>
         <span>按作品标题相似度匹配（原来的方式）。文件名和作品标题基本一致、只差一点后缀时用这个。</span>
       </button>
     </div>
     <p class="read-only-note">两种方式都需要您逐个确认，不会自动绑定。文件名里明确写了作者（例如"作者：AAA"）时，只会在这位作者的作品里匹配。</p>`,
    `<button class="quiet-button" data-action="close-modal">取消</button>`,
    "is-roomy"));
}

function confirmAction(title, message, label, action, keepOpen = false) {
  // keepOpen：设置弹窗里做二次确认时不关掉下面的设置弹窗
  if (!keepOpen) closeModal();
  state.pendingConfirmation = action;
  showModal(modal(title, `<p class="confirm-copy">${escapeHtml(message)}</p>`, `<button class="quiet-button" data-action="close-modal">取消</button><button class="danger-button" data-action="confirm-action">${escapeHtml(label)}</button>`));
}

async function runConfirmedAction() {
  const action = state.pendingConfirmation;
  state.pendingConfirmation = null;
  closeModal();
  if (action) await action();
}

function authorModal(author = {}) {
  // 融合出来的作者自己没有主页（主页都属于成员账号，用户 2026-11-25）：这里只读展示，
  // 后端 save_author 也会把 homepage 锁成原值，前端改了也存不进去。
  const merged = Number(author.accounts) > 0;
  const homepageField = merged
    ? `<div class="form-field">Pixiv 作者主页
        <div class="account-links" id="merged-homepage-links"><span class="import-faint">读取中…</span></div>
        <input type="hidden" name="homepage" value="${escapeHtml(author.homepage || "")}">
        <small>这是融合出来的作者：主页属于各个账号，不能在这里改。要改请分别编辑原来的账号。</small>
      </div>`
    : `<label class="is-homepage-field">Pixiv 作者主页 <input name="homepage" type="url" value="${escapeHtml(author.homepage || "")}" placeholder="https://www.pixiv.net/users/123456"><small>这栏填作者主页或任意一篇作品链接都行 —— 贴的是作品链接时，保存会自动识别出真正的作者。点"同步作者信息"能顺便取回作者名称和头像；保存时只保留到作者 ID。</small></label>`;
  showModal(modal(author.id ? "编辑作者" : "新增作者", `
    <form id="author-form" class="form-stack">
      <input type="hidden" name="id" value="${author.id || ""}">
      <input type="hidden" name="avatarManaged" value="${author.avatarManaged ? "true" : "false"}">
      <label>作者名称 <input name="name" maxlength="80" value="${escapeHtml(author.name || "")}" placeholder="例如：某位作者"><small>留空也行 —— 留空时保存会靠下面的 Pixiv 主页取回作者名；填了名字就直接按你填的存，不再额外联网。</small></label>
      <div class="form-field">作者别名
        <div class="alias-editor" data-author-alias>
          <div class="tag-editor-list">${aliasChips(author.aliases)}</div>
          <input id="alias-editor-input" placeholder="输入别名后按 Enter 添加" autocomplete="off">
        </div>
        <small>回车添加、点 × 删除；搜索作者时输入别名同样能搜到这位作者。</small>
      </div>
      ${homepageField}
      <label>头像文件 <div class="path-input"><input name="avatarPath" value="${escapeHtml(author.avatarPath || "")}" readonly placeholder="尚未选择"><button type="button" class="quiet-button" data-action="pick-avatar">选择图片</button></div></label>
      <label>备注 <textarea name="notes" rows="3" placeholder="可记录来源、说明等">${escapeHtml(author.notes || "")}</textarea></label>
    </form>`, `${author.id ? `<button class="danger-button" data-action="delete-author" data-author-id="${author.id}">删除作者</button>` : ""}<span class="footer-spacer"></span><button class="quiet-button" data-action="sync-author-profile">同步作者信息</button><button class="quiet-button" data-action="close-modal">取消</button><button class="primary-button" form="author-form" type="submit">保存作者</button>`));
  if (merged) void fillMergedHomepages(author.id);
}

/** 编辑融合作者时，把各成员账号的主页列出来（只读，点一下能打开）。 */
async function fillMergedHomepages(authorId) {
  const holder = document.querySelector("#merged-homepage-links");
  if (!holder) return;
  let accounts = [];
  try {
    accounts = await invoke("author_accounts", { authorId });
  } catch (error) {
    accounts = [];
  }
  const links = (accounts || []).filter((account) => String(account.homepage || "").trim());
  holder.innerHTML = links.length
    ? links.map((account) => {
      const missing = String(account.missingSince || "").trim() ? "（已销号）" : "";
      const sync = account.lastSyncAt ? `同步于 ${syncLabel(account.lastSyncAt)}` : "还没同步过";
      const tip = `${account.name} · ${sync}${missing ? " · Pixiv 上找不到这个主页" : ""}`;
      return `<button class="homepage-link" title="${escapeHtml(tip)}" data-action="open-external-url" data-url="${escapeHtml(account.homepage)}">${icon("link", 13)}<span>${escapeHtml(account.name || "账号")}${missing}</span></button>`;
    }).join("")
    : `<span class="import-faint">组内账号都还没填主页</span>`;
}

function importModal() {
  showModal(modal("新建作品", `
    <div class="import-tabs"><button class="filter-button is-active" data-tab="paste">粘贴文本</button><button class="filter-button" data-tab="file">Excel / CSV</button><button class="filter-button" data-tab="folder">文件夹</button><button class="filter-button" data-tab="single">文件</button></div>
    <form id="paste-import-form" class="form-stack import-panel" data-panel="paste">
      <label>固定开头 <input name="prefix" placeholder="例如：2025-"><small>只导入以该字符串开头的整行；行首日期会被提取。</small></label>
      <label>网页文本 <textarea name="text" rows="11" placeholder="每行一条作品名称，例如：\n2025-10-05（插画附+改编图文）～希儿&布洛妮娅.txt"></textarea></label>
    </form>
    <form id="file-import-form" class="form-stack import-panel is-hidden" data-panel="file">
      <label>作品名称列 <input name="column" type="number" min="1" value="1"><small>未选择时默认第一列。</small></label>
      <label>选择 Excel 或 CSV 文件 <div class="path-input"><input name="filePath" readonly placeholder="尚未选择文件"><button type="button" class="quiet-button" data-action="pick-import-file">选择文件</button></div></label>
    </form>
    <form id="folder-import-form" class="form-stack import-panel is-hidden" data-panel="folder">
      <label>选择作品文件夹 <div class="path-input"><input name="folderPath" readonly placeholder="尚未选择文件夹"><button type="button" class="quiet-button" data-action="pick-import-folder">选择文件夹</button></div><small>会递归找出文件夹里所有的 <strong>TXT、EPUB、HTML、PDF、Word</strong> 文件（以及自定义分组用的文件夹），文件名里的发布日期会自动提取。勾中新建的会顺手<strong>绑成完整版并搬进这位作者的完整版目录</strong>。最小作品字数可在设置中调整。</small></label>
    </form>
    <form id="single-import-form" class="form-stack import-panel is-hidden" data-panel="single">
      <label>选择作品文件 <div class="path-input"><input name="singlePath" readonly placeholder="尚未选择文件"><button type="button" class="quiet-button" data-action="pick-import-single">选择文件</button></div><small>只收<strong>一个</strong> <strong>TXT、EPUB、HTML、PDF、Word</strong> 文件，文件名里的发布日期会自动提取。新建时会顺手<strong>绑成完整版并搬进这位作者的完整版目录</strong>。整批导入请用「文件夹」方式。</small></label>
      <div class="bind-drop-zone is-wide" id="single-drop-zone" title="把作品文件从资源管理器拖到这里也行">${icon("upload", 16)}<span>也可以把文件拖到这里</span></div>
    </form>`, `<button class="quiet-button" data-action="close-modal">取消</button><button class="primary-button" data-action="submit-import">预览新建结果</button>`));
}

/**
 * 卡片上选中文字后右键：给的是「搜索」菜单 —— 把选中那截文字丢到设置里配好的网站上搜去。
 * 完整版是从别的网站弄来的，这功能就是为它准备的；没配网站时给个直达设置的入口，不留空菜单。
 * 文本要在弹菜单的那一刻就存下来 —— 点菜单按钮时浏览器已经把选区清掉了。
 */
function cardSearchMenu(work, selectedText) {
  state.copyPayload = { text: selectedText };
  const preview = selectedText.length > 20 ? `${selectedText.slice(0, 20)}…` : selectedText;
  // 每个配好的网站一条：点一下就用系统浏览器打开它的搜索页，网站名高亮着，一眼看清去哪家
  // 要搜的文字已经在顶上一行亮着了，每行就不必再重复一遍，免得三行写满同样的字
  const search = state.searchSites.map((site) => `<button data-action="search-site" data-url="${escapeHtml(site.url)}">${icon("search", 18)}在 <span class="menu-site">${escapeHtml(site.name)}</span> 搜索选中文字</button>`).join("");
  // 菜单只留搜索这一件事（编辑标签走空白处右键），别再往里塞第二个用途
  showModal(modal("搜索选中文字", `<div class="menu-list">
    <p class="menu-selection">搜这段文字：<b>${escapeHtml(preview)}</b></p>
    ${search || `<button data-action="open-search-settings">${icon("plus", 18)}还没配搜索网站，点这里去添加</button>`}
  </div>`, '<button class="quiet-button" data-action="close-modal">关闭</button>'));
}

// 原来这里的 workMenu（作品卡「三个点」菜单）已删除（v1.2.1）：
// 点三个点直接开作品详情弹窗，菜单里的每一项都搬进详情页对应区块了。
// 唯一没保留的是「打开阅读版」的旧判断条件（只在绑定文件是 html/epub 时才给）——
// 现在改由后端 work_reading_path 查真实存在的阅读版文件，比按扩展名猜更准。

// 原来这里的 editTagsModal（作品卡右键 →「编辑标签」弹窗）已删除（v1.2.2）：
// 加 / 删标签改成详情页「标签」块里就地做（addDetailTag / removeDetailTag）；
// 弹窗底部那个「打开本地目录」详情页「文件」块本来就有；「保存标签」按钮不再需要 ——
// 现在是改一下存一下，不会有「攒着改完忘了保存」这种事。

async function refreshSeriesView() {
  if (!state.seriesView) return;
  if (state.seriesView.kind === "detail") {
    state.seriesItems = await invoke("list_series_works", { authorId: state.activeAuthor.id, seriesId: state.seriesView.id });
  } else {
    state.seriesItems = await invoke("list_series", { authorId: state.activeAuthor.id });
  }
}

async function setWorkSeries(workId, seriesId, seriesOrder) {
  await invoke("set_work_series", { authorId: state.activeAuthor.id, workId, seriesId, seriesOrder });
  closeModal();
  await refreshWorks();
  await refreshSeriesView();
  render();
  toast("作品已加入系列", "success");
}

/**
 * 新建系列（v1.2.96）。空系列是允许存在的 —— 后端 series_catalog 靠 LEFT JOIN 让它显示出来，
 * 之后再往里放作品就行。
 */
async function createSeriesDialog(presetTitle = "") {
  showModal(modal("新建系列", `
    <form id="series-create-form" class="form-stack">
      <label>系列名称 <input name="title" required maxlength="120" value="${escapeHtml(presetTitle)}" placeholder="例如：雾海档案短篇系列"><small>同一作者下不能重名。建好之后是空系列，再把作品放进来。</small></label>
    </form>`, '<button class="quiet-button" data-action="close-modal">取消</button><button class="primary-button" form="series-create-form" type="submit">新建</button>'));
}

async function submitCreateSeries(event) {
  event.preventDefault();
  const values = Object.fromEntries(new FormData(event.currentTarget).entries());
  const title = String(values.title || "").trim();
  if (!title) { toast("系列名不能为空", "error"); return; }
  try {
    await invoke("create_series", { authorId: state.activeAuthor.id, title });
    closeModal();
    await refreshSeriesView();
    render();
    toast(`已新建系列「${title}」`, "success");
  } catch (error) {
    toast(String(error), "error");
  }
}

/** 重命名系列（v1.2.96）：只改目录名 + 归属作品的 series_title，序号、绑定都不动。 */
async function renameSeriesDialog(seriesId, currentTitle) {
  showModal(modal("重命名系列", `
    <form id="series-rename-form" class="form-stack">
      <input type="hidden" name="seriesId" value="${escapeHtml(seriesId)}">
      <label>系列名称 <input name="title" required maxlength="120" value="${escapeHtml(currentTitle)}"><small>下一轮同步如果 Pixiv 那边的系列名不同，这个名字会被同步覆盖回 Pixiv 的叫法。</small></label>
    </form>`, '<button class="quiet-button" data-action="close-modal">取消</button><button class="primary-button" form="series-rename-form" type="submit">保存</button>'));
}

async function submitRenameSeries(event) {
  event.preventDefault();
  const values = Object.fromEntries(new FormData(event.currentTarget).entries());
  const title = String(values.title || "").trim();
  if (!title) { toast("系列名不能为空", "error"); return; }
  try {
    await invoke("rename_series", { authorId: state.activeAuthor.id, seriesId: values.seriesId, title });
    closeModal();
    await refreshSeriesView();
    render();
    toast(`系列已更名为「${title}」`, "success");
  } catch (error) {
    toast(String(error), "error");
  }
}

/**
 * 删除系列（v1.2.96，用户拍板「按解绑做」）：目录删掉，里面的作品**只解绑、不删作品**。
 */
function deleteSeriesConfirm(seriesId, title, workCount) {
  const extra = workCount ? `里面的 ${workCount} 篇作品不会被删除，只是不再属于这个系列。` : "这个系列里还没有作品。";
  confirmAction("删除系列", `确定删除系列「${title}」吗？${extra}`, "删除系列", async () => {
    try {
      const unbound = await invoke("delete_series", { authorId: state.activeAuthor.id, seriesId });
      await refreshSeriesView();
      render();
      toast(unbound ? `已删除系列，${unbound} 篇作品已解绑` : "系列已删除", "success");
    } catch (error) {
      toast(String(error), "error");
    }
  });
}

/** 系列卡片右键菜单（v1.2.96）：重命名 / 删除系列。左键单击仍是打开系列详情。 */
function seriesCardMenu(series) {
  state.seriesMenuTarget = { id: series.id, title: series.title, workCount: series.workCount || 0 };
  showModal(modal("系列操作", `<div class="menu-list">
    <p class="menu-selection">系列：<b>${escapeHtml(series.title)}</b></p>
    <button data-action="rename-series-menu">${icon("edit", 18)}重命名系列</button>
    <button data-action="delete-series-menu">${icon("trash", 18)}删除系列</button>
  </div>`, '<button class="quiet-button" data-action="close-modal">关闭</button>'));
}

function seriesOrderOptions(maxOrder, selectedOrder) {  const upper = Math.max(1, Number(maxOrder || 0) + 1, Number(selectedOrder || 0));
  return Array.from({ length: upper }, (_, index) => {
    const value = index + 1;
    return `<option value="${value}" ${value === Number(selectedOrder) ? "selected" : ""}>${value}</option>`;
  }).join("");
}

async function chooseSeriesForWork(workId) {
  const work = findWork(workId);
  if (!work) return;
  const series = await invoke("list_series", { authorId: state.activeAuthor.id });
  if (!series.length) {
    toast("当前作者还没有可加入的系列，请先同步作品", "info");
    return;
  }
  closeModal();
  // v1.3.8：合并成一个「调整系列」弹窗 —— 有系列也能**更换系列**（当前系列从只读变下拉），
  // 切换时序号联动；用户要求的「退出此系列」按钮撤掉。
  const options = series
    .map((item) => `<option value="${escapeHtml(item.id)}" data-max-order="${item.maxOrder || 0}" ${item.id === work.seriesId ? "selected" : ""}>${escapeHtml(item.title)}</option>`)
    .join("");
  const current = series.find((item) => item.id === work.seriesId) || null;
  const defaultOrder = current
    ? work.seriesOrder || Math.max(1, Number(current.maxOrder || 0) + 1)
    : Math.max(1, Number(series[0]?.maxOrder || 0) + 1);
  showModal(modal("调整系列", `<form id="series-form" class="form-stack"><label>选择系列<select name="seriesId" id="series-id">${options}</select></label><label>系列序号<select name="seriesOrder" id="series-order">${seriesOrderOptions(Math.max(Number(current?.maxOrder || 0), defaultOrder), defaultOrder)}</select><small>不能与同一系列中的其他作品重复；换系列时序号会自动改成新系列末尾。</small></label></form>`, '<button class="quiet-button" data-action="close-modal">取消</button><button class="primary-button" data-action="set-work-series" data-work-id="' + workId + '">保存</button>'));
  const seriesSelect = document.querySelector("#series-id");
  const orderSelect = document.querySelector("#series-order");
  const populateOrders = () => {
    const maxOrder = Number(seriesSelect.selectedOptions[0]?.dataset.maxOrder || 0);
    // 切回「原来那个系列」给回它自己的序号；切到别的系列默认追加到末尾
    const selected = String(seriesSelect.value) === String(work.seriesId || "") && work.seriesOrder
      ? work.seriesOrder
      : maxOrder + 1;
    orderSelect.innerHTML = seriesOrderOptions(maxOrder, selected);
  };
  seriesSelect.onchange = populateOrders;
}

async function bindEvents() {
  // 简介里的外链（Pixiv 简介本身是 HTML）：点了交给系统浏览器，
  // 别让 webview 自己导航过去 —— 在应用窗口里跳走会把整个界面顶掉。捕获阶段拦，监听只绑一次。
  if (!window.__detailLinksBound) {
    window.__detailLinksBound = true;
    document.addEventListener("click", (event) => {
      const link = event.target?.closest?.("a.detail-link");
      if (!link) return;
      event.preventDefault();
      openExternalUrl(link.getAttribute("href") || "").catch((error) => toast(String(error), "error"));
    }, true);
  }

  // 右下角「回到顶部 / 滚到底部」：滚动或窗口变化时刷新可用状态（监听只绑一次）
  if (!window.__scrollJumpBound) {
    window.__scrollJumpBound = true;
    window.addEventListener("scroll", updateScrollJump, { passive: true });
    window.addEventListener("resize", updateScrollJump);
  }
  updateScrollJump();
  // 「所有作品」瀑布流的哨兵：每次重画都是一个新节点，这里重新挂一遍
  ensureLoadMoreObserver();
  // 界面上的措辞统一成「新建作品」（弹窗标题在 importModal() 那边已经改过，这句只兜图标按钮上的旧文案）
  app.querySelectorAll('[data-action="import-works"] span').forEach((label) => { label.textContent = "新建作品"; });
  app.querySelectorAll('[data-action="sync-pixiv"] span').forEach((label) => { label.textContent = "同步作品"; });
  const libraryActions = app.querySelector(".work-topbar .topbar-actions");
  if (libraryActions && state.activeAuthor && !state.seriesView && !state.bulkMode && !libraryActions.querySelector(".series-library-button")) {
    const button = document.createElement("button");
    button.className = "icon-text-button series-library-button";
    button.innerHTML = `${icon("series", 18)}<span>系列作品</span>`;
    button.addEventListener("click", openSeriesLibrary);
    libraryActions.prepend(button);
  }
  const bindingBar = app.querySelector(".binding-bar");
  if (bindingBar && state.activeAuthor && !app.querySelector(".library-summary")) {
    bindingBar.insertAdjacentHTML("afterend", `<div class="library-summary"><span>作品 <strong>${state.activeAuthor.workCount}</strong></span><span>完整版 <strong>${state.activeAuthor.purchasedCount}</strong></span><span>预览版 <strong>${Math.max(0, state.activeAuthor.workCount - state.activeAuthor.purchasedCount)}</strong></span><span>带图版 <strong>${state.activeAuthor.imagesCount || 0}</strong></span></div>`);
  }
  const authorSearch = app.querySelector("#author-search");
  if (authorSearch) {
    authorSearch.oncompositionstart = () => { authorSearch.dataset.composing = "true"; };
    authorSearch.oncompositionend = (event) => {
      delete authorSearch.dataset.composing;
      authorSearch.dataset.skipNextInput = "true";
      state.authorQuery = event.target.value;
      render();
      restoreSearchFocus("author-search");
    };
    authorSearch.oninput = (event) => {
      if (event.isComposing || authorSearch.dataset.composing) return;
      if (authorSearch.dataset.skipNextInput) { delete authorSearch.dataset.skipNextInput; return; }
      state.authorQuery = event.target.value;
      render();
      restoreSearchFocus("author-search");
    };
    authorSearch.onkeydown = (event) => {
      if (event.key !== "Enter" || event.isComposing || authorSearch.dataset.composing) return;
      event.preventDefault();
      state.authorQuery = event.currentTarget.value;
      render();
      restoreSearchFocus("author-search");
    };
  }
  const workSearch = app.querySelector("#work-search");
  if (workSearch) {
    workSearch.oncompositionstart = () => { workSearch.dataset.composing = "true"; };
    const commitWorkSearch = async (query, fromEnter = false) => {
      // 「正文内容」这一档不筛当前列表 —— 正文不在数据库里，得去正文搜索页扫盘。
      // 打字阶段只是把词记下来（避免每敲一个字扫一遍库），回车才跳过去。
      if (state.searchField === "body") {
        if (!fromEnter) {
          state[state.homeView === "allWorks" && !state.activeAuthor ? "allWorksQuery" : "workQuery"] = query;
          render();
          restoreSearchFocus("work-search");
          return;
        }
        await runBodySearchInPlace(query);
        restoreSearchFocus("work-search");
        return;
      }
      const inAllWorks = state.homeView === "allWorks" && !state.activeAuthor;
      const queryKey = inAllWorks ? "allWorksQuery" : "workQuery";
      // v1.3.41：非正文搜索（标题 / 标签 / 简介…）统一回到「加入时间由新到旧」
      if (inAllWorks) state.allWorksSort = "added_desc";
      state[queryKey] = query;
      if (inAllWorks) await refreshAllWorks(); else await refreshWorks();
      if (state[queryKey] !== query) return;
      render();
      restoreSearchFocus("work-search");
    };
    workSearch.oncompositionend = (event) => {
      delete workSearch.dataset.composing;
      workSearch.dataset.skipNextInput = "true";
      commitWorkSearch(event.target.value);
    };
    workSearch.oninput = async (event) => {
      if (event.isComposing || workSearch.dataset.composing) return;
      if (workSearch.dataset.skipNextInput) { delete workSearch.dataset.skipNextInput; return; }
      await commitWorkSearch(event.target.value);
    };
    workSearch.onfocus = () => {
      // 历史下拉只在「正文内容」档 + 空框时展开（跟原来独立页面一个规矩）
      if (state.searchField !== "body" || workSearch.value.trim()) return;
      state.textSearchHistoryOpen = true;
      syncTextSearchHistoryPanel();
    };
    workSearch.onblur = () => {
      state.textSearchHistoryOpen = false;
      syncTextSearchHistoryPanel();
    };
    workSearch.onkeydown = async (event) => {
      if (event.key === "Escape" && state.textSearchHistoryOpen) {
        event.preventDefault();
        state.textSearchHistoryOpen = false;
        syncTextSearchHistoryPanel();
        return;
      }
      if (event.key !== "Enter" || event.isComposing || workSearch.dataset.composing) return;
      event.preventDefault();
      await commitWorkSearch(event.currentTarget.value, true);
    };
  }
  // 收藏夹与浏览历史的搜索框：跟作品库同一套路子，中文输入法期间不重绘
  const collectionSearch = app.querySelector("#collection-search");
  if (collectionSearch) {
    collectionSearch.oncompositionstart = () => { collectionSearch.dataset.composing = "true"; };
    const commitCollectionSearch = async (query, fromEnter = false) => {
      if (state.searchField === "body") {
        if (!fromEnter) {
          state.collectionQuery = query;
          render();
          restoreSearchFocus("collection-search");
          return;
        }
        await runBodySearchInPlace(query);
        restoreSearchFocus("collection-search");
        return;
      }
      state.collectionQuery = query;
      await refreshCollectionWorks();
      if (state.collectionQuery !== query) return;
      render();
      restoreSearchFocus("collection-search");
    };
    collectionSearch.oncompositionend = (event) => {
      delete collectionSearch.dataset.composing;
      collectionSearch.dataset.skipNextInput = "true";
      commitCollectionSearch(event.target.value);
    };
    collectionSearch.oninput = async (event) => {
      if (event.isComposing || collectionSearch.dataset.composing) return;
      if (collectionSearch.dataset.skipNextInput) { delete collectionSearch.dataset.skipNextInput; return; }
      await commitCollectionSearch(event.target.value);
    };
    collectionSearch.onfocus = () => {
      if (state.searchField !== "body" || collectionSearch.value.trim()) return;
      state.textSearchHistoryOpen = true;
      syncTextSearchHistoryPanel();
    };
    collectionSearch.onblur = () => {
      state.textSearchHistoryOpen = false;
      syncTextSearchHistoryPanel();
    };
    collectionSearch.onkeydown = async (event) => {
      if (event.key === "Escape" && state.textSearchHistoryOpen) {
        event.preventDefault();
        state.textSearchHistoryOpen = false;
        syncTextSearchHistoryPanel();
        return;
      }
      if (event.key !== "Enter" || event.isComposing || collectionSearch.dataset.composing) return;
      event.preventDefault();
      await commitCollectionSearch(event.currentTarget.value, true);
    };
  }
  const collectionSort = app.querySelector("#collection-sort");
  if (collectionSort) collectionSort.onchange = async (event) => { state.collectionSort = event.target.value; await refreshCollectionWorks(); render(); };
  const historySearch = app.querySelector("#history-search");
  if (historySearch) {
    historySearch.oncompositionstart = () => { historySearch.dataset.composing = "true"; };
    const commitHistorySearch = async (query) => {
      state.historyQuery = query;
      await refreshHistory();
      if (state.historyQuery !== query) return;
      render();
      restoreSearchFocus("history-search");
    };
    historySearch.oncompositionend = (event) => {
      delete historySearch.dataset.composing;
      historySearch.dataset.skipNextInput = "true";
      commitHistorySearch(event.target.value);
    };
    historySearch.oninput = async (event) => {
      if (event.isComposing || historySearch.dataset.composing) return;
      if (historySearch.dataset.skipNextInput) { delete historySearch.dataset.skipNextInput; return; }
      await commitHistorySearch(event.target.value);
    };
    historySearch.onkeydown = async (event) => {
      if (event.key !== "Enter" || event.isComposing || historySearch.dataset.composing) return;
      event.preventDefault();
      await commitHistorySearch(event.currentTarget.value);
    };
  }
  const watchLaterSearch = app.querySelector("#watch-later-search");
  if (watchLaterSearch) {
    watchLaterSearch.oncompositionstart = () => { watchLaterSearch.dataset.composing = "true"; };
    const commitWatchLaterSearch = async (query) => {
      state.watchLaterQuery = query;
      await refreshWatchLater();
      if (state.watchLaterQuery !== query) return;
      render();
      restoreSearchFocus("watch-later-search");
    };
    watchLaterSearch.oncompositionend = (event) => {
      delete watchLaterSearch.dataset.composing;
      watchLaterSearch.dataset.skipNextInput = "true";
      commitWatchLaterSearch(event.target.value);
    };
    watchLaterSearch.oninput = async (event) => {
      if (event.isComposing || watchLaterSearch.dataset.composing) return;
      if (watchLaterSearch.dataset.skipNextInput) { delete watchLaterSearch.dataset.skipNextInput; return; }
      await commitWatchLaterSearch(event.target.value);
    };
    watchLaterSearch.onkeydown = async (event) => {
      if (event.key !== "Enter" || event.isComposing || watchLaterSearch.dataset.composing) return;
      event.preventDefault();
      await commitWatchLaterSearch(event.currentTarget.value);
    };
  }
  // Pixiv 收藏页的搜索是**纯前端过滤**（整份收藏已经在 state 里了），不用重查后端
  const bookmarkSearch = app.querySelector("#bookmark-search");
  if (bookmarkSearch) {
    const commitBookmarkSearch = (query) => {
      state.pixivBookmarksQuery = query;
      render();
      restoreSearchFocus("bookmark-search");
    };
    bookmarkSearch.oncompositionstart = () => { bookmarkSearch.dataset.composing = "true"; };
    bookmarkSearch.oncompositionend = (event) => {
      delete bookmarkSearch.dataset.composing;
      bookmarkSearch.dataset.skipNextInput = "true";
      commitBookmarkSearch(event.target.value);
    };
    bookmarkSearch.oninput = (event) => {
      if (event.isComposing || bookmarkSearch.dataset.composing) return;
      if (bookmarkSearch.dataset.skipNextInput) { delete bookmarkSearch.dataset.skipNextInput; return; }
      commitBookmarkSearch(event.target.value);
    };
  }
  // 收藏页「更新后自动下载新增收藏」（v1.3.41）
  const autoDownloadToggle = app.querySelector("#bookmark-auto-download");
  if (autoDownloadToggle) autoDownloadToggle.onchange = async (event) => {
    const next = event.target.checked;
    const previous = state.pixivAutoDownload;
    state.pixivAutoDownload = next;
    try {
      await invoke("set_pixiv_auto_download", { enabled: next });
      toast(next ? "以后点「更新」会下载新增收藏" : "以后点「更新」只刷新收藏列表", "success");
    } catch (error) {
      state.pixivAutoDownload = previous;
      event.target.checked = previous;
      toast(`设置没保存：${error}`, "error");
    }
  };
  // 点历史项时别让输入框先失焦 —— 一失焦 onblur 就把面板收走，click 根本落不到按钮上
  const textSearchHistoryPanelElement = app.querySelector("#text-search-history");
  if (textSearchHistoryPanelElement) textSearchHistoryPanelElement.onpointerdown = (event) => event.preventDefault();
  const sortSelect = app.querySelector("#sort-select");
  if (sortSelect) sortSelect.onchange = async (event) => {
    if (state.homeView === "allWorks" && !state.activeAuthor) {
      state.allWorksSort = event.target.value;
      await refreshAllWorks();
    } else {
      state.sort = event.target.value;
      await refreshWorks();
    }
    render();
  };
  const searchField = app.querySelector("#search-field");
  if (searchField) searchField.onchange = async (event) => {
    state.searchField = event.target.value;
    // 从「正文内容」切回其它搜索时，排序也要从「命中从多到少」退回「加入时间由新到旧」
    if (state.homeView === "allWorks" && !state.activeAuthor && state.searchField !== "body") {
      state.allWorksSort = "added_desc";
    }
    // 收藏夹视图也吃这个范围（v1.2.7 起），它的数据源跟另外两个列表不是同一个
    if (state.homeView === "collections" && state.activeCollection) await refreshCollectionWorks();
    else if (state.homeView === "allWorks" && !state.activeAuthor) await refreshAllWorks();
    else await refreshWorks();
    render();
  };

  // 工具栏上的同义词小开关（v1.3.39）：不打开面板也能直接开关，状态即时落盘
  const synonymToggle = app.querySelector("#synonyms-quick-toggle");
  if (synonymToggle) synonymToggle.onchange = async (event) => {
    const previous = state.synonyms.enabled;
    state.synonyms = { ...state.synonyms, enabled: event.target.checked };
    if (!(await persistSynonyms())) {
      state.synonyms = { ...state.synonyms, enabled: previous };
      event.target.checked = previous;
      return;
    }
    render();
    // 已经停在正文搜索结果上：开关一改就按当前词重算，别让人以为没生效
    if (state.searchField === "body" && state.textSearchQuery && state.homeView === "allWorks" && !state.activeAuthor) {
      state.synonymsSearchStale = false;
      runBodySearchInPlace(state.textSearchQuery);
      return;
    }
    // 开着却一组词都没有：直接把面板打开，省得点完开关什么都没发生
    if (state.synonyms.enabled && !state.synonyms.groups.length) openSynonymsPanel();
  };

  document.querySelectorAll("[data-action]").forEach((element) => {
    if (element.dataset.bound) return;
    element.dataset.bound = "true";
    element.addEventListener("click", async (event) => {
    event.stopPropagation();
    const { action, authorId, workId, status, url } = element.dataset;
    try {
      if (action === "go-home") { state.authorReturnTo = null; state.activeAuthor = null; state.homeView = "authors"; state.seriesView = null; state.seriesItems = []; state.authorQuery = ""; await refreshAuthors(); render(); }
      // 进「所有作品」也从头来：上一页点亮的筛选不带过来（v1.2.32）
      if (action === "go-all-works") { state.authorReturnTo = null; resetWorksListFilters(); state.activeAuthor = null; state.homeView = "allWorks"; state.seriesView = null; state.seriesItems = []; await refreshAllWorks(); render(); }
      // 作者作品库的返回箭头回到「所有作品」：保留原来那份搜索词，别让人回来发现搜索被清了（v0.3.68）
      if (action === "back-to-all-works") { state.authorReturnTo = null; resetWorksListFilters(); state.activeAuthor = null; state.homeView = "allWorks"; state.seriesView = null; state.seriesItems = []; await refreshAllWorks(); render(); }
      if (action === "open-author") { await openAuthorLibrary(Number(authorId)); return; }
      if (action === "help") { state.activeAuthor = null; state.homeView = "help"; state.seriesView = null; state.seriesItems = []; render(); }
      if (action === "open-external-url") { event.preventDefault(); await openExternalUrl(url); }      if (action === "new-author") authorModal();
      if (action === "edit-author") { const author = state.authors.find((item) => item.id === Number(authorId)) || state.activeAuthor; authorModal(author); }
      if (action === "sync-author-profile") await syncAuthorProfile();
      if (action === "sync-all-authors") await syncAllAuthors();
      if (action === "close-modal") closeModal();
      if (action === "open-synonyms") { await openSynonymsPanel(); return; }
      if (action === "synonym-add") { addSynonymRow(); return; }
      // 版本 / 配图 / 收藏夹都是后端 SQL 条件（作者库、所有作品、收藏夹三处各一份），改完要重查当前列表。
      // 重查哪一份交给 refreshActiveList()，这里别自己按 homeView 分支 —— 漏一种组合会静默不刷新
      if (action === "status") { state.status = status; await refreshActiveList(); render(); }
      if (action === "images-filter") { state.imagesFilter = element.dataset.imagesFilter || "all"; await refreshActiveList(); render(); }
      if (action === "favorites-only") { if (state.homeView === "allWorks" && !state.activeAuthor) { state.allWorksFavoritesOnly = !state.allWorksFavoritesOnly; await refreshAllWorks(); } else { state.authorFavoritesOnly = !state.authorFavoritesOnly; await refreshWorks(); } render(); }
      // 工具栏那个「仅看带图版」是面板「配图 · 有图」的快捷开关：同一个字段，两处显示，
      // 不会出现「工具栏亮着、面板说无图」这种自相矛盾的状态
      if (action === "images-only") { state.imagesFilter = state.imagesFilter === "has" ? "all" : "has"; await refreshActiveList(); render(); }
      if (action === "serial-latest") { state.serialLatestOnly = !state.serialLatestOnly; render(); }
      // 只切一个 body 类 + 按钮自己的高亮：不重绘，免得把滚动位置和搜索框焦点一起冲掉
      if (action === "toggle-character-names") {
        state.showCharacterNames = !state.showCharacterNames;
        applyCharacterNameDisplay();
        saveViewState();
        element.classList.toggle("is-active", state.showCharacterNames);
        return;
      }
      // 已读 / 评分筛选是纯前端过滤（数据都在列表里了），不用回后端重查
      // 封面角色名条的「+N」：就地展开 / 收起全部角色名。不整页重绘（重绘会把展开状态冲掉），
      // 也不会顺带把作品打开 —— 委托入口第一行就是 stopPropagation（v1.2.40）
      if (action === "expand-characters") {
        element.closest(".work-characters")?.classList.toggle("is-expanded");
      }
      if (action === "read-filter") { state.readFilter = toggleFilterValue(state.readFilter, element.dataset.readFilter); render(); }
      if (action === "authors-starred-only") { state.authorsStarredOnly = !state.authorsStarredOnly; render(); }
      if (action === "scroll-top") { scrollLibraryTo("top"); return; }
      if (action === "scroll-bottom") { scrollLibraryTo("bottom"); return; }
      if (action === "import-works") importModal();
      if (action === "sync-pixiv") pixivSyncModal();
      if (action === "scan-preview") await scanPreview();
      // v1.3.9：和作者库的「指定作者自动匹配」并成同一套 —— 作者固定为当前作品库这位（不再先选作者）。
      // 匹配范围＝设置里的「完整版自动匹配文件夹」（这是「指定作者自动匹配」的既定语义）。
      if (action === "scan-purchased") pickMatchMode({ action: "auto-group", authorId: state.activeAuthor.id, authorName: state.activeAuthor.name }, "关联完整版文件", `先选择用哪种方式在「${escapeHtml(state.activeAuthor.name)}」的作品里匹配（匹配范围＝设置里的「完整版自动匹配文件夹」）。`);
      if (action === "pick-match-mode") {
        const mode = element.dataset.mode === "character" ? "character" : "title";
        const intent = state.pendingMatch;
        state.pendingMatch = null;
        closeModal();
        if (intent?.action === "auto-group") await autoGroupPurchasedFiles(intent.authorId ?? null, intent.authorName || "", mode);
        return;
      }
      // 作品卡上的「三个点」现在直接开详情页，原来那个菜单的功能都搬进详情里了
      if (action === "work-menu") await openWorkDetail(Number(workId));
      if (action === "open-series") await openSeriesDetail(element.dataset.seriesId, element.dataset.seriesTitle, state.seriesView?.returnTo || "works");
      if (action === "open-all-series") await openAllWorksSeries(Number(authorId), element.dataset.seriesId, element.dataset.seriesTitle);
      if (action === "open-series-card") await openSeriesDetail(element.dataset.seriesId, element.dataset.seriesTitle, "overview");
      if (action === "close-series-view") await closeSeriesView();
      // 系列的新建 / 重命名 / 删除（v1.2.96）
      if (action === "create-series") await createSeriesDialog();
      if (action === "rename-series-menu") { const target = state.seriesMenuTarget; closeModal(); if (target) await renameSeriesDialog(target.id, target.title); }
      if (action === "delete-series-menu") { const target = state.seriesMenuTarget; closeModal(); if (target) deleteSeriesConfirm(target.id, target.title, target.workCount); }
      if (action === "set-work-series") {
        const form = document.querySelector("#series-form");
        const values = Object.fromEntries(new FormData(form).entries());
        await setWorkSeries(Number(workId), values.seriesId, Number(values.seriesOrder));
      }
      if (action === "remove-author-alias") removeAuthorAlias(Number(element.dataset.index));
      // 已收藏 ⇒ 再点一下＝**直接取消**（用户 2026-10-12 的规则）；没收藏才弹选择器。
      // 想改归属就进详情里那个「调整」入口（那边的语义才是不动收藏状态、只换夹子）。
      if (action === "pick-collection") {
        const pickedWork = findWork(Number(workId));
        if (pickedWork && pickedWork.favorite) {
          await invoke("set_work_collections", { workId: Number(workId), collectionIds: [] });
          await refreshAfterWorkFlagChange();
          toast("已取消收藏", "success");
        } else {
          closeModal();
          await openCollectionPicker(Number(workId));
        }
      }
      // 作品详情弹窗（v1.2.0）
      if (action === "cycle-read-state") await cycleReadState(Number(workId));
      if (action === "detail-read-state") await setDetailMeta({ readState: Number(element.dataset.readState) });
      if (action === "detail-rate") await setDetailMeta({ rating: Number(element.dataset.rating) });
      if (action === "detail-remove-tag") await removeDetailTag(Number(element.dataset.index));
      if (action === "detail-pick-collection") await openDetailPicker(Number(workId));
      if (action === "detail-set-author-name") { await assignWorkAuthorByName(Number(workId)); return; }
      if (action === "detail-pick-author") { await openWorkAuthorPicker(Number(workId)); return; }
      if (action === "pick-author-for-work") {
        const pickedAuthor = (state.authors || []).find((item) => Number(item.id) === Number(element.dataset.authorId));
        closeModal();
        if (pickedAuthor) await assignWorkAuthor(Number(workId), pickedAuthor.id, pickedAuthor.name || "这位作者");
        return;
      }
      if (action === "detail-open-path") await invoke("open_local_path", { path: element.dataset.path, parent: false });
      if (action === "detail-open-dir") {
        // 后端会带回一句"为什么没能选中文件"（比如路径超长），有就提示出来（v1.2.90）
        const note = await invoke("open_local_path", { path: element.dataset.path, parent: true });
        if (note) toast(String(note), "info");
      }
      if (action === "detail-open-dir") await invoke("open_local_path", { path: element.dataset.path, parent: true });
      if (action === "detail-open-author") { closeModal(); await openAuthorLibrary(Number(authorId)); }
      if (action === "detail-open-work") {
        // 打开就算「在读」。后端 open_work 只往上抬、**刻意不覆盖**手动标的「已读」，
        // 前端这份内存镜像得守同一条规矩，否则本来已读的作品点一下开会当场显示成「在读」
        const openedId = Number(workId);
        await invoke("open_work", { workId: openedId });
        const opened = findWork(openedId) || state.detailWorkSnapshot;
        if (opened) opened.readState = Math.max(Number(opened.readState) || 0, 1);
        refreshDetailDom();
      }
      if (action === "detail-open-reading") await openWorkReading(Number(workId));
      if (action === "detail-open-pixiv") await openExternalUrl(element.dataset.url);
      if (action === "detail-series") { closeModal(); await chooseSeriesForWork(Number(workId)); }
      // 原来「三个点」菜单里的功能，现在都在详情页里（v1.2.1）
      if (action === "detail-toggle-synopsis") toggleDetailSynopsis();
      if (action === "detail-open-directory") {
        // 后端会带回一句"为什么没定位到文件"（比如路径超长），有就提示出来（v1.2.85）
        const note = await invoke("open_work_directory", { workId: Number(workId) });
        if (note) toast(String(note), "info");
      }
      if (action === "detail-set-version") await detailSetVersion(Number(workId), element.dataset.asFull === "1");
      if (action === "detail-bind-file") await detailBindFile(Number(workId));
      if (action === "detail-bind-preview") await detailBindPreview(Number(workId));
      if (action === "detail-bind-cover") await detailBindCover(Number(workId));
      if (action === "detail-toggle-images") await detailToggleImages(Number(workId));
      if (action === "detail-download") await detailDownload(Number(workId), element.dataset.format);
      if (action === "convert-work-epub") await convertWorkToEpub(Number(workId), element);
      if (action === "detail-delete") detailDeleteWork(Number(workId));
      if (action === "detail-delete-files") detailDeleteWorkWithFiles(Number(workId));
      // 「我的收藏」上栏要列收藏作者，顺手把作者表刷新一次，别拿启动时那份旧的（v1.2.32）
      if (action === "go-collections") {
        state.authorReturnTo = null; state.activeAuthor = null; state.homeView = "collections"; state.seriesView = null; state.seriesItems = []; state.activeCollection = null; state.activeAuthorCollection = null; state.collectionQuery = "";
        // v1.3.31：进这页先保证「我的收藏」和作者那套的默认夹都存在。
        // 两边的默认夹本来都是"收藏的时候才按需建"，于是从没收藏过的人进来看到的是两个空状态；
        // 用户要求作者收藏夹也要有默认夹（和作品那套一样），这里一并兜住。
        // 失败就算了 —— 按库里现有的渲染，不该因为这一步卡住整页。
        await invoke("ensure_default_collection").catch(() => {});
        await invoke("ensure_default_author_collection").catch(() => {});
        await refreshCollections(); await refreshAuthorCollections(); await refreshAuthors(); render();
      }
      if (action === "go-history") { state.authorReturnTo = null; state.activeAuthor = null; state.homeView = "history"; state.seriesView = null; state.seriesItems = []; state.historyQuery = ""; await refreshHistory(); render(); }
      if (action === "go-watch-later") { state.authorReturnTo = null; state.activeAuthor = null; state.homeView = "watchLater"; state.seriesView = null; state.seriesItems = []; state.watchLaterQuery = ""; await refreshWatchLater(); render(); }
      // Pixiv 收藏：**每次点进来都重读一遍** —— 「本地库有没有」是后端现算的（用户要求）
      if (action === "go-pixiv-bookmarks") { state.authorReturnTo = null; state.activeAuthor = null; state.homeView = "pixivBookmarks"; state.seriesView = null; state.seriesItems = []; await refreshPixivBookmarks(); render(); }
      // 散篇：进页面时重拉一次列表（刚下完的作品要能立刻看到）
      // 散篇页和作品库共用同一份筛选 state，进来先复位（v1.2.33）—— 否则会带着上一个列表的条件进来
      // 散篇页默认按「最近添加」倒序（v1.2.91）：进页面时复位筛选顺带把排序也复位，
      // 否则会带着上次在作品库选的「日期从新到旧」进来 —— 用户 2026-10-14 明确要添加时间序。
      if (action === "open-stray") { state.authorReturnTo = null; state.activeAuthor = null; state.homeView = "stray"; state.seriesView = null; state.seriesItems = []; resetWorksListFilters(); state.sort = "added_desc"; state.bulkMode = false; state.selectedWorkIds.clear(); await refreshStray(); await refreshStrayWorks(); render(); }
      if (action === "add-stray") await addStrayFromUrl();
      if (action === "refresh-pixiv-bookmarks") await updatePixivBookmarks();
      // 「添加散篇」的提交：拿表单里的链接去下，下完自动关弹窗
      if (action === "submit-stray") {
        const url = document.querySelector('#stray-form [name="url"]')?.value.trim() || "";
        if (!url) { toast("先贴一个作品链接", "info"); return; }
        closeModal();
        await runAddStray(url);
      }
      // 「从 Pixiv 收藏新增作者」的提交：只做勾上的那些
      if (action === "submit-import-authors") {
        const checked = [...document.querySelectorAll('[data-role="bookmark-author-check"]:checked')].map((box) => box.value);
        if (!checked.length) { toast("一位都没勾选，先勾上要建的", "info"); return; }
        closeModal();
        await runBookmarkAuthorImport(checked);
      }
      // 清单顶上那两颗：就地改勾选，不重开弹窗（重开会把滚动位置丢掉）
      if (action === "bookmark-author-select-all" || action === "bookmark-author-select-none") {
        const on = action === "bookmark-author-select-all";
        document.querySelectorAll('[data-role="bookmark-author-check"]').forEach((box) => { box.checked = on; });
      }
      if (action === "bookmark-filter") { state.pixivBookmarksFilter = element.dataset.filter || "all"; render(); }
      if (action === "import-bookmark-authors") await importBookmarkAuthors();
      if (action === "go-missing-full") { state.authorReturnTo = null; state.activeAuthor = null; state.seriesView = null; state.seriesItems = []; state.homeView = "missingFull"; state.missingFullAuthorId = null; await refreshMissingFull(); render(); }
      // 高级筛选面板：开合、三档条件、清空
      if (action === "toggle-filter-panel") {
        // 收藏夹列表平时只有进「我的收藏」页才拉；面板里要列收藏夹，打开前先补齐
        if (!state.filterPanelOpen && !state.collections.length) await refreshCollections();
        state.filterPanelOpen = !state.filterPanelOpen;
        render();
      }
      if (action === "rating-filter") { state.ratingFilter = toggleFilterValue(state.ratingFilter, element.dataset.ratingFilter); render(); }
      if (action === "words-filter") { state.wordsFilter = toggleFilterValue(state.wordsFilter, element.dataset.wordsFilter); render(); }
      if (action === "image-count-filter") { state.imageCountFilter = toggleFilterValue(state.imageCountFilter, element.dataset.imageCountFilter); render(); }
      if (action === "collection-filter") {
        // 收藏夹是关系数据，前端筛不了 —— 改完要重新查库。-1 = 任意收藏夹
        const picked = Number(element.dataset.collectionFilter);
        state.collectionFilter = Number.isFinite(picked) ? picked : 0;
        await refreshActiveList();
        render();
      }
      if (action === "clear-filters") { state.readFilter = []; state.ratingFilter = []; state.wordsFilter = []; state.imageCountFilter = []; state.collectionFilter = 0; state.imagesFilter = "all"; state.status = "all"; await refreshActiveList(); render(); }
      if (action === "load-more-all-works") await loadMoreAllWorks();
      // v1.3.34：作者作品库 / 收藏夹也分批了
      if (action === "load-more-works") await loadMoreWorksPage();
      if (action === "load-more-collection-works") await loadMoreCollectionWorks();
      // 待补完整版工作台
      if (action === "open-missing-author") { state.missingFullAuthorId = Number(element.dataset.authorId) || null; state.missingFullFilter = "todo"; render(); }
      if (action === "back-to-missing-authors") { state.missingFullAuthorId = null; render(); }
      if (action === "missing-full-filter") { state.missingFullFilter = element.dataset.filter || "todo"; render(); }
      if (action === "mark-missing-full") {
        const workId = Number(element.dataset.workId);
        const nextState = Number(element.dataset.state) || 0;
        await invoke("set_works_need_full_state", { workIds: [workId], state: nextState });
        await refreshMissingFull();
        render();
        toast(nextState === 0 ? "已恢复成未处理" : nextState === 1 ? "标记为「已找过·没有」" : "标记为「不打算补」", "info");
      }
      // 待补完整版的批量标记（v1.2.9）：勾选走的是批量操作那套 selectedWorkIds
      if (action === "missing-bulk-enter") { state.missingFullBulk = true; state.selectedWorkIds.clear(); render(); }
      if (action === "missing-bulk-exit") { state.missingFullBulk = false; state.selectedWorkIds.clear(); render(); }
      if (action === "missing-toggle-select") { toggleWorkSelection(Number(element.dataset.workId)); }
      if (action === "missing-select-all") {
        const mine = missingFullVisibleWorks();
        const allSelected = mine.length > 0 && mine.every((work) => state.selectedWorkIds.has(work.id));
        if (allSelected) mine.forEach((work) => state.selectedWorkIds.delete(work.id));
        else mine.forEach((work) => state.selectedWorkIds.add(work.id));
        render();
      }
      if (action === "missing-bulk-mark") {
        const workIds = [...state.selectedWorkIds];
        if (!workIds.length) { toast("先勾选要标记的作品", "info"); return; }
        const nextState = Number(element.dataset.state) || 0;
        try {
          const changed = await invoke("set_works_need_full_state", { workIds, state: nextState });
          state.selectedWorkIds.clear();
          await refreshMissingFull();
          // 标完可能整批离开了当前这一档（比如「未处理」→「已找过」），
          // 列表空了就自动退回作者列表，别让用户对着空页面发愣
          if (!missingFullVisibleWorks().length) state.missingFullBulk = false;
          render();
          toast(`已标记 ${changed} 篇为「${nextState === 0 ? "未处理" : nextState === 1 ? "已找过·没有" : "不打算补"}」`, "success");
        } catch (error) {
          toast(String(error), "error");
        }
      }
      // 筛选模板（v1.2.9）
      if (action === "go-filter-views") { state.authorReturnTo = null; state.activeAuthor = null; state.seriesView = null; state.seriesItems = []; state.homeView = "filterViews"; await refreshAllWorks(); if (!state.collections.length) await refreshCollections(); await refreshFilterViews(); render(); }
      // 历史下拉挂在哪个搜索框下面（.search-field-wrap 里），就把词填进哪个框、按那页的规矩就地搜
      const historyHostId = element.closest(".search-field-wrap")?.querySelector("input")?.id === "collection-search" ? "collection-search" : "work-search";
      if (action === "use-text-search-history") {
        state.textSearchHistoryOpen = false;
        await runBodySearchInPlace(element.dataset.query || "");
        restoreSearchFocus(historyHostId);
      }
      if (action === "remove-text-search-history") {
        // 删完重画一遍：面板里少一行、剩下的位置全变，一并对齐（下拉这时本来就该开着）
        removeTextSearchHistory(element.dataset.query);
        render();
        restoreSearchFocus(historyHostId);
      }
      if (action === "clear-text-search-history") {
        clearTextSearchHistory();
        state.textSearchHistoryOpen = false;
        render();
      }
      if (action === "save-filter-view") { closeModal(); filterViewNameModal(); }
      if (action === "submit-filter-view") { await submitFilterViewName(); }
      if (action === "open-filter-view") {
        const view = state.filterViews.find((item) => item.id === Number(element.dataset.viewId));
        if (!view) { toast("这个模板已经不在了，刷新一下", "error"); return; }
        await applyFilterView(view);
      }
      if (action === "update-filter-view") {
        const view = state.filterViews.find((item) => item.id === Number(element.dataset.viewId));
        if (!view) { toast("这个模板已经不在了，刷新一下", "error"); return; }
        try {
          await invoke("update_filter_view", { id: view.id, payload: currentFilterPayload() });
          await refreshFilterViews();
          render();
          toast(`模板「${view.name}」已改成当前这条件`, "success");
        } catch (error) {
          toast(String(error), "error");
        }
      }
      if (action === "rename-filter-view") {
        const view = state.filterViews.find((item) => item.id === Number(element.dataset.viewId));
        if (!view) { toast("这个模板已经不在了，刷新一下", "error"); return; }
        closeModal();
        filterViewNameModal(view);
      }
      if (action === "submit-filter-view-rename") { await submitFilterViewRename(Number(element.dataset.viewId)); }
      if (action === "delete-filter-view") {
        const view = state.filterViews.find((item) => item.id === Number(element.dataset.viewId));
        if (!view) { toast("这个模板已经不在了，刷新一下", "error"); return; }
        closeModal();
        await confirmAction("删除筛选模板", `确定要删掉「${escapeHtml(view.name)}」吗？只会删掉这套条件，作品一篇都不会动。`, "删除", async () => {
          try {
            await invoke("delete_filter_view", { id: view.id });
            await refreshFilterViews();
            render();
            toast(`已删除模板「${view.name}」`, "success");
          } catch (error) {
            toast(String(error), "error");
          }
        });
      }
      // 一键标已读 / 未读（卡片左下角）
      if (action === "toggle-read") await toggleWorkRead(Number(element.dataset.workId));
      // 合集 EPUB
      if (action === "card-rate") await setCardRating(Number(element.dataset.workId), Number(element.dataset.rating));
      if (action === "match-series-bundle") await matchSeriesBundle();
      if (action === "pick-series-match") await confirmSeriesMatch();
      if (action === "bind-series-bundle") await bindSeriesBundle();
      if (action === "confirm-series-bundle") await confirmSeriesBundle();
      if (action === "bundle-select-all") toggleBundleSelection(true);
      if (action === "bundle-select-none") toggleBundleSelection(false);
      if (action === "export-series-epub") {
        await exportAnthology(`series:${element.dataset.seriesId}`, element.dataset.seriesTitle || "系列合集");
      }
      // 合集阅读（v1.3.68）：合成一本 EPUB 后直接打开，不再走「另存为」
      if (action === "read-series-anthology") {
        await readAnthology(`series:${element.dataset.seriesId}`, element.dataset.seriesTitle || "系列合集");
      }
      if (action === "export-collection-epub") {
        await exportAnthology(`collection:${element.dataset.collectionId}`, element.dataset.collectionName || "收藏夹合集");
      }
      // 系列连续读
      if (action === "series-continue") await continueSeriesReading();      if (action === "open-collection") { const collection = state.collections.find((item) => item.id === Number(element.dataset.collectionId)); if (!collection) { toast("这个收藏夹已经不在了，刷新一下", "error"); return; } closeModal(); state.activeCollection = collection; resetWorksListFilters(); await refreshCollectionWorks(); render(); }
      if (action === "back-to-collections") { state.activeCollection = null; state.activeAuthorCollection = null; state.collectionQuery = ""; await refreshCollections(); await refreshAuthorCollections(); render(); }
      if (action === "collection-menu") { closeModal(); collectionMenu(element.dataset.collectionId); }
      if (action === "create-collection") { closeModal(); collectionNameModal("create"); }
      if (action === "rename-collection") {
        const collection = state.collections.find((item) => item.id === Number(element.dataset.collectionId));
        if (!collection) { toast("这个收藏夹已经不在了，刷新一下", "error"); return; }
        closeModal(); collectionNameModal("rename", collection.id, collection.name);
      }
      if (action === "delete-collection") { closeModal(); await deleteCollection(element.dataset.collectionId); }
      if (action === "submit-collection-name") { await submitCollectionName(element.dataset.mode, element.dataset.collectionId, element.dataset.kind || "work"); }
      // ---- 作者收藏夹（v1.2.33）：和作品收藏夹相互独立的一套 ----
      if (action === "create-author-collection") { closeModal(); collectionNameModal("create", 0, "", "author"); }
      if (action === "rename-author-collection") {
        const authorCollection = state.authorCollections.find((item) => item.id === Number(element.dataset.collectionId));
        if (!authorCollection) { toast("这个作者收藏夹已经不在了，刷新一下", "error"); return; }
        closeModal(); collectionNameModal("rename", authorCollection.id, authorCollection.name, "author");
      }
      if (action === "delete-author-collection") { closeModal(); deleteAuthorCollection(element.dataset.collectionId); }
      if (action === "author-collection-menu") { closeModal(); authorCollectionMenu(element.dataset.collectionId); }
      if (action === "open-author-collection") {
        const authorCollection = state.authorCollections.find((item) => item.id === Number(element.dataset.collectionId));
        if (!authorCollection) { toast("这个作者收藏夹已经不在了，刷新一下", "error"); return; }
        closeModal(); state.activeCollection = null; state.activeAuthorCollection = authorCollection; await refreshAuthorCollectionAuthors(); render();
      }
      // 同上（作者那套）：已收藏 ⇒ 再点＝从所有作者收藏夹里移除
      if (action === "pick-author-collections") {
        const pickedAuthorId = Number(element.dataset.authorId);
        const pickedAuthor = state.authors.find((item) => item.id === pickedAuthorId);
        if (pickedAuthor && pickedAuthor.starred) {
          await invoke("set_author_collections", { authorId: pickedAuthorId, collectionIds: [] });
          await refreshAuthors();
          await refreshAuthorCollections();
          if (state.activeAuthorCollection) await refreshAuthorCollectionAuthors();
          render();
          toast("已取消收藏", "success");
        } else {
          await openAuthorPicker(pickedAuthorId);
        }
      }
      if (action === "author-picker-toggle") {
        const pickId = Number(element.dataset.collectionId);
        state.authorPickerSelected = state.authorPickerSelected.includes(pickId) ? state.authorPickerSelected.filter((item) => item !== pickId) : [...state.authorPickerSelected, pickId];
        refreshAuthorPickerDom();
      }
      if (action === "author-picker-create") {
        const pickInput = document.querySelector("#author-picker-new-name");
        const pickName = (pickInput?.value || "").trim();
        if (!pickName) { toast("先给作者收藏夹起个名字", "error"); pickInput?.focus(); return; }
        try {
          const created = await invoke("create_author_collection", { name: pickName });
          await refreshAuthorCollections();
          state.authorPickerSelected = [...state.authorPickerSelected, created.id];
          refreshAuthorPickerDom();
        } catch (error) { toast(String(error), "error"); }
      }
      if (action === "author-picker-clear") {
        await invoke("set_author_collections", { authorId: Number(state.authorPickerId), collectionIds: [] });
        closeModal();
        await refreshAuthors();
        await refreshAuthorCollections();
        if (state.activeAuthorCollection) await refreshAuthorCollectionAuthors();
        render();
        toast("已取消收藏", "success");
        state.authorPickerId = null;
        state.authorPickerSelected = [];
        return;
      }
      if (action === "author-picker-save") {
        const authorPickerId = Number(state.authorPickerId);
        const wasStarred = Boolean(state.authors.find((item) => item.id === authorPickerId)?.starred);
        // 一个夹子都没勾 ⇒ 放进默认的「我的收藏」（作者那套）
        const pickedAuthorCollectionIds = state.authorPickerSelected.length
          ? state.authorPickerSelected
          : [await invoke("ensure_default_author_collection")];
        await invoke("set_author_collections", { authorId: authorPickerId, collectionIds: pickedAuthorCollectionIds });
        // 新收藏的作者放到作者库**首位**（用户 2026-10-12 要求）；本来就在夹子里的不挪它
        if (!wasStarred) {
          const order = [authorPickerId, ...state.authors.map((item) => item.id).filter((id) => id !== authorPickerId)];
          await invoke("set_author_order", { authorIds: order });
        }
        closeModal();
        await refreshAuthors();
        await refreshAuthorCollections();
        if (state.activeAuthorCollection) await refreshAuthorCollectionAuthors();
        render();
        toast(state.authorPickerSelected.length ? "已更新作者收藏夹" : "已加入「我的收藏」", "success");
        state.authorPickerId = null;
        state.authorPickerSelected = [];
        return;
      }
      if (action === "remove-author-from-collection") {
        await invoke("remove_authors_from_author_collections", { authorIds: [Number(element.dataset.authorId)], collectionIds: [Number(element.dataset.collectionId)] });
        await refreshAuthors();
        await refreshAuthorCollections();
        await refreshAuthorCollectionAuthors();
        render();
        toast("已从本夹移出", "success");
        return;
      }
      // 单篇「散篇转正」：把这一篇的作者转成正式作者
      if (action === "promote-stray-work") {
        const promoteAuthorId = Number(element.dataset.authorId);
        const promoteWork = state.strayWorks.find((item) => item.id === Number(element.dataset.workId));
        const promoteName = promoteWork?.authorName || "这位作者";
        const promoteCount = state.strayWorks.filter((item) => item.authorId === promoteAuthorId).length;
        confirmAction("散篇作者转正", `把「${promoteName}」转成正式作者？他名下的 ${promoteCount} 篇作品会一起回到作者库，之后就会出现在作者库里（不是下载）。`, "转正", () => promoteStrayAuthors([promoteAuthorId], `已把「${promoteName}」转正`));
      }
      // 「批量转正」（v1.2.34）：进批量操作模式，用同一套勾选 / 框选 / 全选挑要转正的作者，
      // 再点批量条上的「转正 N 位作者」—— 不再是「当前列表全转」。
      if (action === "promote-stray-batch") {
        state.bulkMode = true;
        state.selectedWorkIds.clear();
        render();
        toast("点卡片勾选，或按住鼠标拖框选，再点批量条上的「转正」", "info");
        return;
      }
      // 批量条上的「转正 N 位作者」：把勾选作品所属的作者（去重）一次转正
      if (action === "promote-stray-selected") {
        const picked = state.strayWorks.filter((work) => state.selectedWorkIds.has(work.id));
        const promoteAuthorIds = [...new Set(picked.map((work) => work.authorId))];
        if (!promoteAuthorIds.length) { toast("先勾选要转正的作品", "info"); return; }
        confirmAction("批量转正", `把勾选的 ${picked.length} 篇作品所属的 ${promoteAuthorIds.length} 位作者一次转成正式作者？转正后他们的作品会回到作者库（不是下载）。`, "转正", async () => {
          await promoteStrayAuthors(promoteAuthorIds, "已批量转正");
          state.bulkMode = false;
          state.selectedWorkIds.clear();
          render();
        });
      }
      if (action === "picker-toggle") {
        const id = Number(element.dataset.collectionId);
        state.pickerSelected = state.pickerSelected.includes(id) ? state.pickerSelected.filter((item) => item !== id) : [...state.pickerSelected, id];
        refreshPickerDom();
      }
      if (action === "picker-create") {
        const input = document.querySelector("#picker-new-name");
        const name = (input?.value || "").trim();
        if (!name) { toast("先给收藏夹起个名字", "error"); input?.focus(); return; }
        const created = await invoke("create_collection", { name });
        await refreshCollections();
        state.pickerSelected = [...state.pickerSelected, created.id];
        refreshPickerDom();
      }
      // 已收藏时的「取消收藏」出口（卡片按钮已是开关，这里是详情「调整」那条路的）
      if (action === "picker-clear") {
        await invoke("set_work_collections", { workId: Number(state.pickerWorkId), collectionIds: [] });
        closeModal();
        await refreshAfterWorkFlagChange();
        toast("已取消收藏", "success");
        state.pickerWorkId = null;
        state.pickerSelected = [];
        return;
      }
      if (action === "picker-save") {
        // 一个夹子都没勾 ⇒ 放进默认的「我的收藏」（用户 2026-10-12 的规则）：
        // 先让后端把那个夹找出来（没有就建），再传它的 id。
        const pickedCollectionIds = state.pickerSelected.length
          ? state.pickerSelected
          : [await invoke("ensure_default_collection")];
        await invoke("set_work_collections", { workId: Number(state.pickerWorkId), collectionIds: pickedCollectionIds });
        closeModal();
        await refreshAfterWorkFlagChange();
        toast(state.pickerSelected.length ? "已更新收藏夹" : "已加入「我的收藏」", "success");
        state.pickerWorkId = null;
        state.pickerSelected = [];
        return;
      }
      if (action === "open-history-work") { await invoke("open_work", { workId: Number(workId) }); await refreshHistory(); if (state.homeView === "watchLater") await refreshWatchLater(); render(); }
      if (action === "remove-history") { await invoke("remove_history", { workId: Number(workId) }); await refreshHistory(); render(); }
      if (action === "clear-history") { await clearHistory(); }
      if (action === "toggle-watch-later") await toggleWatchLater(Number(workId));
      if (action === "remove-watch-later") { await invoke("remove_watch_later", { workId: Number(workId) }); await refreshWatchLater(); render(); }
      if (action === "clear-watch-later") await clearWatchLater();
      // 设置面板里清历史：二次确认弹窗叠在设置上面，别把设置一起关掉（keepOpen）
      if (action === "clear-history-settings") {
        confirmAction("清空浏览历史", "确定清空全部浏览记录吗？这不影响作品本身。", "清空", async () => {
          await invoke("clear_history");
          await refreshHistory();
          toast("浏览历史已清空", "success");
        }, true);
      }
      if (action === "toggle-has-images") { await invoke("toggle_has_images", { workId: Number(workId) }); await refreshAfterWorkFlagChange(); }
      if (action === "toggle-select") toggleWorkSelection(Number(workId));
      if (action === "bulk-mode") toggleBulkMode();
      if (action === "select-all") toggleSelectAll();
      // 作者库批量选择（v1.3.18）+ 分享包导出 / 导入
      if (action === "author-bulk-mode") toggleAuthorBulkMode();
      if (action === "author-select-all") toggleSelectAllAuthors();
      if (action === "toggle-author-select") toggleAuthorSelection(Number(authorId));
      if (action === "export-share-package") await exportSharePackage();
      // 作者融合（v1.3.61）
      if (action === "author-merge-start") startAuthorMerge();
      if (action === "author-merge") openAuthorMergeDialog();
      if (action === "author-merge-confirm") await confirmAuthorMerge();
      if (action === "author-unmerge") unmergeAuthorDialog();
      if (action === "dup-review") await openDuplicateReview();
      if (action === "dup-apply") await applyDuplicateReview();
      if (action === "export-author-package") await exportAuthorSharePackage();
      if (action === "import-data-pick") await pickImportDataFile();
      if (action === "copy-selected-full") await copySelectedToFull();
      if (action === "set-images-selected") await setSelectedHasImages();
      if (action === "delete-selected") await deleteSelectedWorks();
      if (action === "delete-selected-files") await deleteSelectedWorksWithFiles();
      // 批量操作扩展（v1.2.0）
      if (action === "bulk-read-state") await bulkSetReadState(Number(element.dataset.readState));
      if (action === "bulk-add-collection") bulkCollectionPicker();
      if (action === "bulk-collection-submit") await submitBulkCollection();
      if (action === "bulk-collection-toggle") {
        const id = Number(element.dataset.collectionId);
        state.bulkCollectionIds = state.bulkCollectionIds.includes(id) ? state.bulkCollectionIds.filter((item) => item !== id) : [...state.bulkCollectionIds, id];
        refreshBulkCollectionDom();
      }
      if (action === "bulk-collection-create") {
        const input = document.querySelector("#bulk-picker-new-name");
        const name = (input?.value || "").trim();
        if (!name) { toast("先给收藏夹起个名字", "error"); input?.focus(); return; }
        try {
          const created = await invoke("create_collection", { name });
          await refreshCollections();
          state.bulkCollectionIds = [...state.bulkCollectionIds, created.id];
          refreshBulkCollectionDom();
          toast(`已创建收藏夹「${created?.name || name}」`, "success");
        } catch (error) {
          toast(String(error), "error");
        }
      }
      if (action === "bulk-tag-modal") bulkTagModal();
      if (action === "bulk-tag-submit") await submitBulkTags();
      // 批量补充（v1.2.7）：移出收藏夹 + 设评分
      if (action === "bulk-remove-collection") await bulkRemoveCollectionPicker();
      if (action === "bulk-remove-submit") await submitBulkRemoveCollection();
      if (action === "bulk-remove-toggle") {
        const id = Number(element.dataset.collectionId);
        state.bulkRemoveCollectionIds = state.bulkRemoveCollectionIds.includes(id) ? state.bulkRemoveCollectionIds.filter((item) => item !== id) : [...state.bulkRemoveCollectionIds, id];
        refreshBulkRemoveCollectionDom();
      }
      if (action === "bulk-rating-modal") bulkRatingModal();
      if (action === "bulk-rating-submit") await submitBulkRating(element.dataset.rating);
      // 自动备份（v1.2.7）
      if (action === "backup-now") await backupNow();
      if (action === "restore-backup-file") await restoreBackupFile(element.dataset.path || "");
      if (action === "export-all") await runExport("all");
      if (action === "export-collection") await runExport("collection", Number(state.activeCollection?.id));
      if (action === "export-selected") await runExport("ids", null, [...state.selectedWorkIds]);
      // 维护工具（v1.2.0）
      if (action === "backfill-synopses") await backfillSynopses();
      if (action === "backfill-covers") await backfillCovers();
      if (action === "backfill-novel-images") await backfillNovelImages();
      if (action === "relocate-lost-files") await relocateLostFiles();
      if (action === "relocate-lost-files-apply") await applyRelocateLostFiles();
      if (action === "clear-skipped-novels") {
        try {
          const removed = await invoke("clear_skipped_novels");
          toast(removed ? `已清空 ${removed} 条「太小跳过」记录，下次同步会重新看它们` : "没有需要清空的记录", "success");
        } catch (error) {
          toast(`清空失败：${error}`, "error");
        }
      }
      if (action === "scan-work-files") await scanWorkFiles();
      if (action === "recount-all-word-counts") await recountAllWordCounts(element);
      // v1.3.45：这两条从「维护与数据」搬到了「批量维护」，跟着那一列走统一动作分发
      if (action === "refresh-reading-image-counts") await refreshReadingImageCounts(element);
      if (action === "rescan-has-images") await rescanHasImages(element);
      if (action === "compress-epub-images") await compressEpubImages(element);
      if (action === "clear-missing-bindings") await clearMissingBindings();
      if (action === "download-selected-reading") { await downloadSelectedReadings(element.dataset.format === "epub" ? "epub" : ""); return; }
      if (action === "backfill-images") { await downloadSelectedReadings(""); return; }
      if (action === "pick-avatar") await pickPath("avatarPath", false, ["jpg", "jpeg", "png", "webp"]);
      // 「选择文件夹」那两个按钮随作者弹窗里的目录输入一起去掉了（v1.2.54）：
      // 目录现在一律按「设置 → 文件与目录」的默认目录 + 「作者名(别名)」自动创建
      if (action === "pick-import-file") await pickPath("filePath", false, ["csv", "xlsx", "xls"]);
      if (action === "pick-import-folder") await pickPath("folderPath", true);
      // v1.3.48：「文件」方式 —— 只能挑一个，筛选器与后端白名单对齐
      if (action === "pick-import-single") await pickPath("singlePath", false, ["txt", "epub", "html", "htm", "pdf", "docx", "doc"]);
      if (action === "submit-import") await submitImport();
      if (action === "import-toggle-all") {
        document.querySelectorAll("[data-import-pick]").forEach((box) => { box.checked = element.dataset.checked === "true"; });
        // 勾选状态变了，按钮上的条数也要跟着变
        const confirmButton = document.querySelector('[data-action="import-confirm"]');
        const picked = document.querySelectorAll("[data-import-pick]:checked").length;
        if (confirmButton) {
          confirmButton.textContent = picked ? `确认新建（${picked} 条）` : "确认新建";
          confirmButton.disabled = !picked;
        }
      }
      if (action === "import-confirm") confirmImportPreview();
      if (action === "share-import-toggle-all") {
        document.querySelectorAll("[data-share-pick]").forEach((box) => { box.checked = element.dataset.checked === "true"; });
        syncShareImportCount();
      }
      if (action === "share-import-confirm") await confirmShareImport();
      if (action === "share-import-cancel") {
        // 取消就把刚才为看清单解出来的临时目录删掉（整库包可能有几十 GB）
        const inspected = state.pendingShareImport;
        state.pendingShareImport = null;
        closeModal();
        if (inspected?.ephemeral && inspected.root) {
          invoke("discard_import_root", { root: inspected.root }).catch(() => {});
        }
      }
      if (action === "settings") await settingsModal();
      if (action === "open-update") openUpdateModal();
      // 左下角版本号 = 检查更新（v1.2.38）。**只是检查**：查到新版后由 openUpdateModal()
      // 摆出确认框，真正下载要用户再点一下「下载并更新」，点版本号本身不会开始下载。
      if (action === "check-update-badge") {
        if (state.updateChecking) return;
        state.updateChecking = true;
        render(); // 立刻变「检查中…」——并发探直连+镜像要几秒，没有回执就像没点上
        let result = null;
        try {
          result = await checkForUpdate();
        } finally {
          state.updateChecking = false;
          render();
        }
        // 弹窗必须放在最后一次 render() **之后**：render 会重建整个 app 内容
        if (result?.hasUpdate) openUpdateModal();
      }
      if (action === "check-update") {
        // 先给反馈再等结果：以前探测要挨个排队试源，界面十几秒纹丝不动，看着就像「点了没反应」
        const button = element;
        const label = button.textContent;
        button.disabled = true;
        button.textContent = "正在检查…";
        toast("正在检查更新…", "info");
        try {
          const result = await checkForUpdate();
          // 手点检查时查到新版就直接把更新弹窗摆出来，省得用户再去找左下角
          if (result?.hasUpdate) openUpdateModal();
        } finally {
          button.disabled = false;
          button.textContent = label;
        }
      }
      if (action === "create-shortcut") { await createDesktopShortcut(); return; }
      if (action === "start-update") { await startUpdateDownload(); return; }
      if (action === "ignore-update") {
        ignoreUpdateVersion(element.dataset.version || "");
        if (state.update) state.update.hasUpdate = false;
        closeModal();
        render();
        toast(`已忽略 v${element.dataset.version}，出新的还会提醒`, "info");
      }
      if (action === "open-release-page") {
        // 默认走加速镜像：国内不挂代理也能直接打开（GitHub 直连入口见下一个 action）
        await openExternalUrl(state.update?.releaseMirrorUrl || `${DEFAULT_UPDATE_MIRROR}${RELEASE_PAGE_URL}`);
      }
      if (action === "open-release-direct-page") {
        await openExternalUrl(state.update?.releaseUrl || RELEASE_PAGE_URL);
      }
      if (action === "reset-update-mirrors") {
        const list = await invoke("default_update_mirror_list");
        // 同一类改法，统一走助手（顺手补上原来漏标的 dirty）
        applySettingsValue(document.querySelector('#settings-form [name="updateMirrors"]'), (list || []).join("\n"));
      }
      if (action === "open-pixiv-login") await openPixivLogin(element);
      if (action === "close-pixiv-login") await closePixivLogin(element);
      if (action === "pick-pixiv-cookie") await importPixivCookie();
      if (action === "pick-default-preview") await pickPath("defaultPreviewDir", true);
      if (action === "pick-default-purchased") await pickPath("defaultPurchasedDir", true);
      if (action === "pick-auto-group-dir") await pickPath("autoGroupDir", true);
      if (action === "auto-group") pickMatchMode({ action: "auto-group", authorId: null, authorName: "" }, "完整版自动匹配", "先选择用哪种方式把文件匹配到作品上，然后再开始匹配。");
      if (action === "auto-group-by-author") autoGroupAuthorPicker();
      if (action === "add-search-site") addSearchSiteRow();
      if (action === "remove-search-site") {
        element.closest(".search-site-item")?.remove();
        // 删光了就把提示补回来，别留一片空白让人以为界面坏了
        const siteBox = document.querySelector("#search-site-editor");
        if (siteBox && !siteBox.querySelector(".search-site-row")) siteBox.innerHTML = `<p class="search-site-empty">还没配搜索网站，点下面的「添加网站」加一个。</p>`;
        // 删行不是表单输入，不会触发 input 事件，得自己催一下自动保存
        scheduleSettingsSave(document.querySelector("#settings-form"));
      }
      if (action === "search-site") await runSearchSite(element.dataset.url, state.copyPayload?.text);
      if (action === "open-search-settings") await openSearchSettings();
      if (action === "add-character") await addCharacter();
      if (action === "add-character-game") await addCharacterGame();
      if (action === "toggle-character") await toggleCharacter(Number(element.dataset.id));
      if (action === "delete-character") await deleteCharacter(Number(element.dataset.id));
      if (action === "rename-character-game") await renameCharacterGame(element.dataset.game, element);
      if (action === "delete-character-game") deleteCharacterGame(element.dataset.game);
      if (action === "restore-builtin-characters") restoreBuiltinCharacters();
      if (action === "confirm-auto-group-author") await confirmAutoGroupAuthor();
      if (action === "confirm-pixiv-sync") await syncPixivWorks();
      if (action === "cancel-pixiv-sync") await cancelPixivSync();
      // v1.3.44：终止「压缩 EPUB 插图」。后端只认一个 AtomicBool，发完就立即返回，
      // 正在写的那一本会写完再停（不会留半截包）。
      if (action === "cancel-epub-image-compress") {
        if (state.syncTask && !state.syncTask.cancelling) {
          state.syncTask.cancelling = true;
          state.syncTask.label = "正在停止（这本写完就停）";
          updateSyncFloater();
          try {
            await invoke("cancel_epub_image_compress");
          } catch (error) {
            toast(String(error), "error");
          }
        }
        return;
      }
      // v1.3.7：收起＝换成右下角小球、展开＝换回卡片 —— 两个形态是两套 DOM，直接重渲染
      if (action === "toggle-sync-floater") {
        if (state.syncTask) {
          state.syncTask.collapsed = !state.syncTask.collapsed;
          render();
        }
      }
      // 批量下载阅读版没法中断，只能把进度浮层收起来；任务照跑，结束时照常弹提示
      if (action === "hide-images-progress") { state.syncTask = null; render(); return; }
      if (action === "delete-author") await deleteAuthor(Number(authorId));
      if (action === "export-backup") await exportBackup();
      if (action === "restore-backup") await restoreBackup();
      if (action === "clean-preview-versions") await cleanupPreviewVersions();
      if (action === "confirm-manual-group") await confirmManualGroup();
      if (action === "confirm-action") await runConfirmedAction();
    } catch (error) { toast(String(error), "error"); }
    });
  });

  document.querySelectorAll(".author-card").forEach((card) => {
    if (card.dataset.bound) return;
    card.dataset.bound = "true";
    card.addEventListener("mousedown", (event) => {
      if (event.button === 0) state.cardPressPoint = { x: event.clientX, y: event.clientY };
    });
    card.addEventListener("click", async (event) => {
    if (event.target.closest("button")) return;
    // 在作者名上拖选复制时别顺带把作者切走
    if (isCardDragClick(event, card)) return;
    state.activeAuthor = state.authors.find((author) => author.id === Number(card.dataset.authorId));
    state.homeView = "authors";
    // 进作者作品库：这页的筛选从头来（v1.2.32）
    resetWorksListFilters();
    await refreshWorks(); render();
    });
  });

  // 作者卡拖动排序：按住拖动按钮 0.2 秒把卡片「拿起来」——
  // 拿起那一刻克隆出一层跟手浮层（fixed，跟着指针走、微微倾斜、带大影子），
  // 原位置留成虚化的占位槽，指针划过谁就让谁平滑让位，松手落库。
  // 就是拖桌面图标那个手感：卡片是"被拎起来"的，不是原地换位置。
  document.querySelectorAll(".card-drag").forEach((handle) => {
    if (handle.dataset.bound) return;
    handle.dataset.bound = "true";
    handle.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      const card = handle.closest(".author-card");
      const grid = card?.parentElement;
      if (!card || !grid) return;
      event.preventDefault();
      event.stopPropagation();
      const session = {
        card,
        grid,
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        orderBefore: [...grid.querySelectorAll(".author-card")].map((item) => Number(item.dataset.authorId)),
        armed: false,
        ghost: null,
        grabX: 0,
        grabY: 0,
        timer: 0,
      };
      session.timer = window.setTimeout(() => liftAuthorCard(), AUTHOR_DRAG_HOLD_MS);
      authorDragSession = session;
    });
  });
  if (!document.documentElement.dataset.authorDragBound) {
    document.documentElement.dataset.authorDragBound = "true";
    window.addEventListener("pointermove", (event) => {
      const session = authorDragSession;
      if (!session || event.pointerId !== session.pointerId) return;
      if (!session.armed) {
        // 长按还没到就动了 → 当成误触/滚动，放弃这次拖动
        if (Math.abs(event.clientX - session.startX) > 8 || Math.abs(event.clientY - session.startY) > 8) {
          window.clearTimeout(session.timer);
          authorDragSession = null;
        }
        return;
      }
      event.preventDefault();
      moveAuthorGhost(event.clientX, event.clientY);
      const grid = session.card.parentElement;
      if (!grid) return;
      const target = authorDragTarget(grid, session.card, event.clientX, event.clientY);
      // 已经在这个位置了就别白动 DOM —— 否则 FLIP 每帧算一堆 0 位移，卡片还会抖
      const nextSibling = session.card.nextElementSibling;
      if (target ? nextSibling === target : !nextSibling) return;
      reorderAuthorCards(grid, session.card, target);
    });
    window.addEventListener("pointerup", (event) => {
      if (!authorDragSession || event.pointerId !== authorDragSession.pointerId) return;
      finishAuthorDrag(authorDragSession.armed);
    });
    window.addEventListener("pointercancel", (event) => {
      if (!authorDragSession || event.pointerId !== authorDragSession.pointerId) return;
      finishAuthorDrag(false);
    });
  }

  document.querySelectorAll(".work-card").forEach((card) => {
    if (card.dataset.bound) return;
    card.dataset.bound = "true";
    card.addEventListener("mousedown", (event) => {
      // 右键按下这一刻选区还在（浏览器是 mousedown 之后、contextmenu 之前才清掉它的），
      // 先拍下来，右键菜单要靠它判断「用户是不是选中了文字」；左键按下则清掉旧快照
      state.cardSelectionText = event.button === 2 ? cardSelectedText(card) : "";
      // 记下按下位置；双击（detail ≥ 2）说明用户想选中标题里的词，把排队中的打开撤掉
      if (event.button !== 0) return;
      if (event.detail > 1) cancelPendingCardOpen();
      state.cardPressPoint = { x: event.clientX, y: event.clientY };
    });
    card.addEventListener("click", (event) => {
    if (event.target.closest("button")) return;
    if (state.suppressCardClick) return;
    // 拖动选中文字后浏览器还会补一个 click，这里吃掉它，好让人把标题复制走
    if (isCardDragClick(event, card)) return;
    if (state.bulkMode) { toggleWorkSelection(Number(card.dataset.workId)); return; }
    // 待补工作台的「批量标记」模式下整卡可点＝勾选（和批量操作一致）
    if (state.missingFullBulk) { toggleWorkSelection(Number(card.dataset.workId)); return; }
    // 只有封面图和标题可以打开文件，卡片其他位置（日期、标签等）点击无反应
    if (!event.target.closest(".work-open")) return;
    queueCardOpen(Number(card.dataset.workId), card);
    });
    card.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      const work = findWork(Number(card.dataset.workId));
      if (!work) return;
      // 选中了文字（标题、标签、日期都行）再右键 → 还是给「搜索」菜单：那是它唯一的入口，
      // 删掉就没法用了。没选中的那半边，v1.2.2 起和右下角「三个点」一样**直接开详情页** ——
      // 原来的「编辑标签」弹窗已经并进详情页的标签块，右键不必再分一层。
      // 右键点偏了导致选区被清时，用按下时的快照兜住。
      const selected = cardSelectedText(card) || state.cardSelectionText;
      state.cardSelectionText = "";
      if (selected) { cardSearchMenu(work, selected); return; }
      openWorkDetail(work.id);
    });
  });

  // 新建 / 重命名系列（v1.2.96）：各自一个 submit，理由和别的表单一样 —— 回车要能提交。
  const seriesCreateForm = document.querySelector("#series-create-form");
  if (seriesCreateForm && !seriesCreateForm.dataset.bound) {
    seriesCreateForm.dataset.bound = "true";
    seriesCreateForm.addEventListener("submit", submitCreateSeries);
  }
  const seriesRenameForm = document.querySelector("#series-rename-form");
  if (seriesRenameForm && !seriesRenameForm.dataset.bound) {
    seriesRenameForm.dataset.bound = "true";
    seriesRenameForm.addEventListener("submit", submitRenameSeries);
  }
  const authorForm = document.querySelector("#author-form");
  if (authorForm && !authorForm.dataset.bound) {
    authorForm.dataset.bound = "true";
    authorForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      // v1.3.49：只在「不联网就存不下去」的时候才等网络；等的时候把按钮本身变成进度提示，
      // 否则看上去就是点了一下没反应。空闲文案先存一份，收尾原样换回来。
      const submitButton = event.submitter || null;
      const setAuthorSaving = (text) => {
        if (!submitButton) return;
        if (text) {
          if (!submitButton.dataset.idleText) submitButton.dataset.idleText = submitButton.textContent;
          submitButton.textContent = text;
          submitButton.disabled = true;
          return;
        }
        submitButton.textContent = submitButton.dataset.idleText || "保存作者";
        submitButton.disabled = false;
      };
      try {
        const form = new FormData(event.currentTarget);
        const author = Object.fromEntries(form.entries());
        // 新建作者的表单里没有这两个输入了（v1.2.54）—— 补上空值，让后端按默认目录自动建
        if (!("previewDir" in author)) author.previewDir = "";
        if (!("purchasedDir" in author)) author.purchasedDir = "";
        author.id = author.id ? Number(author.id) : null;
        // 「是不是新建」必须**在这儿**算好（v1.2.66）：下面是"同步作者信息"，撞上散篇时
        // 后端会把库里已有行的 id 交回来、我们填进 author.id —— 要是等填完再算，
        // 新建的作者就会被当成老作者，连带「自动同步他的作品」「排到最后」全被跳过。
        const isNewAuthor = !author.id;
        author.avatarManaged = author.avatarManaged === "true";
        author.aliases = authorAliases().join("|");
        // 名称可以留空（v1.3.4 用户要求）—— 但"名称 + 主页"不能都空：
        // 都空时既没名字可存、也没线索可同步。留空的名字由下面的自动同步补上。
        const hasName = String(author.name || "").trim() !== "";
        if (!hasName && !String(author.homepage || "").trim()) {
          toast("请填作者名，或填 Pixiv 作者主页（保存时会自动同步名称）", "error");
          return;
        }
        // 保存时不再无脑联网（v1.3.49 用户报「不同步作者信息、直接点保存，弹窗卡 3 秒」）：
        // 名字填好了就按你填的落库，Pixiv 上的名字和头像交给「同步作者信息」那个按钮；
        // 只有这两种「不取就存不下去」的情况才当场走一次网络 ——
        // ① 名字空着，必须靠主页取名；② 主页栏贴成了作品链接，必须反查成作者主页
        //    （save_author 会直接拒收作品链接，存下去还会把作品 ID 当作者 UID）。
        // 走网络时按钮上写明正在干什么，不再是一声不吭地卡住。
        const homepage = String(author.homepage || "").trim();
        const novelLink = homepage ? isPixivNovelUrl(homepage) : false;
        if (homepage && (!hasName || novelLink)) {
          setAuthorSaving(hasName ? "正在识别作者主页…" : "正在取作者名…");
          let syncError = null;
          try {
            const profile = await invoke("sync_pixiv_author_profile", { authorId: author.id, homepage });
            // 同步回来的 profile 带 id ⇒ 说明库里**已经有这位**（典型的：他还在「散篇」里，
            // 后端已经顺手转正并把那一行的 id 给了我们）。填上它，保存时就会走「更新」，
            // 而不是插一条新记录（v1.2.65 用户拍板：新增作者撞上散篇直接转正）
            if (profile.id) author.id = profile.id;
            author.homepage = profile.homepage || author.homepage;
            if (String(profile.name || "").trim()) author.name = profile.name;
            if (!author.avatarPath) {
              author.avatarPath = profile.avatarPath || "";
              author.avatarManaged = Boolean(profile.avatarManaged);
            }
          } catch (error) {
            syncError = error;
          } finally {
            setAuthorSaving("");
          }
          if (syncError) {
            // 这两条路没有同步结果就存不下去，直接拦下来说清楚；名字已填、只是主页贴错形式的，
            // 同样得拦住 —— 放过去也会被后端以「这是作品链接」拒掉，白弹一次错。
            if (novelLink || !String(author.name || "").trim()) {
              toast(
                novelLink
                  ? `作者信息同步失败：${syncError}。主页那栏填的是作品链接，认不出作者就没法保存 —— 换成作者主页链接再试。`
                  : `作者信息同步失败：${syncError}。没填作者名，没法保存 —— 填个名字、或修正主页链接再试。`,
                "error",
              );
              return;
            }
            toast(`作者信息同步失败：${syncError}（先按你填的保存）`, "error");
          }
        }
        // （isNewAuthor 在前面的"收完表单"处就算好了 —— 见 v1.2.66 的注释）
        // 新建作者要求先配好两个默认目录（v1.2.54）：目录现在是**自动创建**的，
        // 默认目录空着就建不出来，作者会变成一个没有目录的空壳 —— 直接拦下来
        if (isNewAuthor) {
          const appSettings = state.settings || {};
          const missingDirs = [];
          if (!String(appSettings.defaultPreviewDir || "").trim()) missingDirs.push("预览版文件夹默认目录");
          if (!String(appSettings.defaultPurchasedDir || "").trim()) missingDirs.push("完整版文件夹默认目录");
          if (missingDirs.length) {
            toast(`请先到「设置 → 文件与目录」里填好${missingDirs.join("、")}`, "error");
            return;
          }
        }
        // 不联网的保存有可能撞上「这个主页已经在库里」—— 最常见的是他还在「散篇」里
        // （那一行标着 stray，等你真去收藏这位）。这种时候后端的规矩是：先把散篇转正、
        // 复用那一行，绝不新建第二条。前端不知道库里有没有，所以只在**撞上了**才补这一次
        // 网络（v1.3.49）；没撞上的正常保存，一次都不联网。
        let saved;
        try {
          saved = await invoke("save_author", { author });
        } catch (error) {
          if (!homepage || novelLink || !String(error || "").includes("作者主页已存在")) throw error;
          setAuthorSaving("正在核对作者主页…");
          try {
            const profile = await invoke("sync_pixiv_author_profile", { authorId: null, homepage });
            if (!profile?.id) throw error;
            author.id = profile.id;
            author.homepage = profile.homepage || author.homepage;
            if (String(profile.name || "").trim()) author.name = profile.name;
            if (!author.avatarPath) {
              author.avatarPath = profile.avatarPath || "";
              author.avatarManaged = Boolean(profile.avatarManaged);
            }
            saved = await invoke("save_author", { author });
          } finally {
            setAuthorSaving("");
          }
        }
        // 新作者排到作者库最后（v1.2.49 用户要求）—— 注意是"最后"不是"最前"：
        // 往里加人和"我收藏了这位"是两回事，后者才置顶
        // 换了作者目录 ⇒ **自动**重定位（v1.2.53）：把这些作品里还指着旧目录的路径按新目录
        // 重写（后端逐条校验新位置真有那个文件）。必须在 refreshAuthors 之前取旧值。
        const previousDirs = state.authors.find((item) => Number(item.id) === Number(saved.id));
        for (const [field, oldDir, newDir] of [
          ["preview", previousDirs?.previewDir || "", saved.previewDir || ""],
          ["purchased", previousDirs?.purchasedDir || "", saved.purchasedDir || ""],
        ]) {
          if (!oldDir || !newDir || oldDir === newDir) continue;
          try {
            const report = await invoke("relocate_author_works", { authorId: saved.id, field, oldDir, newDir });
            if (report?.moved) {
              toast(`已自动重新定位 ${report.moved} 篇的${field === "preview" ? "预览版" : "完整版"}路径`, "success");
            }
          } catch (error) {
            console.log("自动重定位跳过:", error);
          }
        }
        // 先把弹窗关掉、界面放开（v1.3.36 用户要求）：挪到最后和重拉作者列表都是全量 IPC
        // （143 位作者连作品计数一起重查），排在关窗前面就是「点确认后弹窗卡几秒」。
        if (state.activeAuthor?.id === saved.id) state.activeAuthor = saved;
        closeModal();
        render();
        if (isNewAuthor) await moveAuthorsToEnd([saved.id]);
        await refreshAuthors();
        // refreshAuthors 之后目录字段才是最新的（自动建目录就发生在保存里），补一次重画
        render();
        // 设置里开了「新建作者时同步其所有作品」→ 新建完直接补一次整库同步
        if (isNewAuthor && (state.settings || {}).syncWorksOnNewAuthor) await syncAuthorsAfterCreate([saved.id]);
      } catch (error) {
        toast(String(error), "error");
      }
    });
  }

  const settingsForm = document.querySelector("#settings-form");
  if (settingsForm && !settingsForm.dataset.bound) {
    const settings = await invoke("get_app_settings");
    document.querySelector("#settings-slot-pixiv")?.insertAdjacentHTML("beforeend", `<label class="delay-settings">Pixiv 抓取间隔 <div class="delay-input"><span>同步作品超过</span><input name="pixivDelayThreshold" type="number" min="1" step="1" value="${Number(settings.pixivDelayThreshold || 150)}"><span>部时，每部间隔</span><input name="pixivDelaySeconds" type="number" min="0" max="60" step="1" value="${Number(settings.pixivDelaySeconds ?? 1)}"><span>秒</span></div><small>超过阈值后，作品详情请求会按此间隔执行，降低连续抓取频率 —— <b>「补抓作品简介」也吃这个设置</b>。默认超过 150 部时每部间隔 1 秒；填 0 秒可关闭间隔。抓简介时如果连续失败，间隔会自动翻倍（最多 60 秒），实在不行会提前停下。</small></label>`);
    // Cookie 体检（v1.2.15）：把框里**当前**的值直接送去测，不等自动保存那半秒 ——
    // 刚粘贴完就点「测试」，测到的必须是他刚粘贴的那份，而不是库里还存着的旧值
    document.querySelector("#settings-slot-pixiv")?.insertAdjacentHTML("beforeend", `<label>Cookie 体检 <div class="cookie-probe"><button type="button" class="quiet-button" data-action="test-pixiv-cookie">测试 Cookie</button><span class="cookie-probe-result" id="cookie-probe-result"></span></div><small>拿当前填的 Cookie 向 Pixiv 发一个只读请求，确认登录还有效 —— 有效就把登录的账号名带出来，方便确认换的是不是想要的那个号。上面换成新的 <b>PHPSESSID</b> 后点一下就能验，不用等同步跑到一半才失败；框里没填东西时测的是已保存的那份。失效只影响 R-18 作品和完整列表，不影响本地已有的文件。</small></label>`);
    document.querySelector('[data-action="test-pixiv-cookie"]')?.addEventListener("click", async (event) => {
      const button = event.currentTarget;
      const slot = document.querySelector("#cookie-probe-result");
      const cookieValue = document.querySelector('[name="pixivCookie"]')?.value || "";
      const paint = (className, text) => {
        if (!slot) return;
        slot.className = `cookie-probe-result ${className}`;
        slot.textContent = text;
      };
      button.disabled = true;
      paint("is-pending", "正在测试…");
      try {
        const probe = await invoke("check_pixiv_cookie", { cookie: cookieValue || null });
        paint(probe.ok ? "is-ok" : "is-bad", probe.message || (probe.ok ? "Cookie 有效。" : "Cookie 不可用。"));
        // 测出有效的当天就别再弹启动提醒了
        if (probe.ok) window.localStorage.removeItem(PIXIV_COOKIE_WARNING_DAY_KEY);
        toast(probe.ok ? "Cookie 有效" : probe.message, probe.ok ? "success" : "error");
      } catch (error) {
        paint("is-bad", String(error));
        toast(String(error), "error");
      } finally {
        button.disabled = false;
      }
    });
    // v1.3.45：原本挂在「维护与数据」末尾注入槽里的两个动作（重算阅读版图片数、Epub插图压缩）
    // 已经搬进第 8 组「批量维护」的静态列表，改由统一的动作分发处理 —— 这里不再插 DOM、也不再单独绑监听。
    settingsForm.dataset.bound = "true";
    // 自动保存（v1.3.9 起**只在不编辑的时候存**，用户 2026-10-14 定）：打字期间一次库都不写，
    // 光标离开输入框（失焦）或编辑结束后统一落盘。老的「停手半秒就保存」在数字 / 关键词这类
    // 连着敲的框上仍有顿感 —— 保存再快也不该插进输入过程里。
    const isTextEditingControl = (element) => {
      const tag = element?.tagName;
      if (tag === "TEXTAREA") return true;
      if (tag !== "INPUT") return false;
      return !["checkbox", "radio", "file", "color", "range"].includes((element.type || "text").toLowerCase());
    };
    settingsForm.addEventListener("input", (event) => {
      // 又在改网址了：上一条「已自动清洗」的说明已经过期，先撤掉。
      // 先用 classList 挡一道再 closest —— 这条监听每个输入框的每次按键都会跑，
      // 而绝大多数按键跟搜索网站根本没关系（v1.3.25）。
      if (event.target?.classList?.contains("search-site-url")) {
        event.target.closest(".search-site-item")?.querySelector(".search-site-hint")?.remove();
      }
      state.settingsDirty = true;
      setSettingsSaveState("改动待保存…", "busy");
      // 勾选 / 下拉这类没有"正在编辑"的状态：立即保存；文本类等失焦（见下面的 focusout）
      if (!isTextEditingControl(event.target)) scheduleSettingsSave(settingsForm);
    });
    // 光标离开输入框：先做网址自动清洗（行是后加的，走委托），然后把攒着的改动落盘
    settingsForm.addEventListener("focusout", (event) => {
      const input = event.target?.closest?.(".search-site-url");
      if (input) {
        const before = input.value;
        cleanSearchUrlInput(input);
        if (input.value !== before) state.settingsDirty = true;
      }
      if (state.settingsDirty) scheduleSettingsSave(settingsForm, 150);
    });
    settingsForm.addEventListener("change", () => scheduleSettingsSave(settingsForm));
    // 表单里已经没有提交按钮，万一按回车触发隐式提交，就当一次「立刻保存」处理
    settingsForm.addEventListener("submit", (event) => { event.preventDefault(); flushSettingsSave(settingsForm); });
    // 数字框只收数字（用户 2026-10-15）：`type="number"` 自己仍放行 e / E / + / - / .，
    // 中文输入法和粘贴还能塞进别的 —— 用户在「最小作品字数」上就敲进去过。
    //
    // ⚠️⚠️ 这里**只能挂 keydown，绝不能挂 beforeinput**。用户 18:04 实测：挂了 beforeinput 之后
    // 「设置里所有输入框」打字和删除都卡，而按上下键调数值完全不卡 —— 差别就在 beforeinput 是
    // **可取消的输入事务事件**：绑了它，浏览器每次输入都得等 JS 走完才继续（WebView2 上这个代价
    // 尤其明显，连普通文本框都跟着遭殃）；上下键不产生输入事务，压根不触发它，所以那会儿一点不卡。
    // keydown 没有这个副作用，也照样能拦住字母和符号（只挡「可打印的单字符」，
    // 退格 / 方向键 / Tab / 回车这些 key.length > 1 的照常放行）。
    const isNumberInput = (element) =>
      element?.tagName === "INPUT" && (element.type || "").toLowerCase() === "number";
    settingsForm.addEventListener("keydown", (event) => {
      if (!isNumberInput(event.target)) return;
      if (event.key.length === 1 && /\D/.test(event.key)) event.preventDefault();
    });
    settingsForm.addEventListener("paste", (event) => {
      if (!isNumberInput(event.target)) return;
      const raw = String(event.clipboardData?.getData("text") || "");
      const cleaned = raw.replace(/\D/g, "");
      if (cleaned === raw) return;
      event.preventDefault();
      // number 框没有光标位置可言（selectionStart 恒为 null），粘贴就整体顶掉；
      // 派发 input 是让上面那条通用监听照常记 dirty 并触发自动保存
      event.target.value = cleaned;
      event.target.dispatchEvent(new Event("input", { bubbles: true }));
    });
    // 点字段名 / 说明文字 / 空白，不再抢输入框焦点（v1.3.26）。
    //
    // 设置页每个字段都是**整个 label 把输入框和说明文字一起包住**，按 HTML 标准，
    // 点 label 内任何位置都等于点它关联的控件 —— 于是「随手点一下输入框旁边想定位光标」
    // 会把焦点挪过去，**顺带触发一次自动保存**（前一个框失焦）。
    // 用户 18:20 连问的「为什么点附近也会选中输入框」「我输入的时候怎么会有数据库操作」
    // 都是它：他以为只在打字，其实那些误点一直在背后触发写库。
    //
    // 只放行两类点击：
    //  · 直接点在控件上（输入框 / 下拉 / 按钮）；
    //  · 勾选框和单选框 —— 点它旁边的文字就能勾，这是习惯用法，保留。
    settingsForm.addEventListener("click", (event) => {
      const label = event.target?.closest?.("label");
      if (!label) return;
      if (event.target.closest("input, textarea, select, button")) return;
      const control = label.querySelector("input, select, textarea");
      const type = (control?.type || "").toLowerCase();
      if (type === "checkbox" || type === "radio") return;
      event.preventDefault();
    });
  }

  // 作者别名输入框：回车就地把别名加进去（不能重开弹窗，否则会丢掉表单里其它未保存的修改）
  const aliasInput = document.querySelector("#alias-editor-input");
  if (aliasInput && !aliasInput.dataset.bound) {
    aliasInput.dataset.bound = "true";
    aliasInput.addEventListener("keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); addAuthorAlias(); } });
  }

  document.querySelectorAll("[data-tab]").forEach((button) => {
    if (button.dataset.bound) return;
    button.dataset.bound = "true";
    button.addEventListener("click", () => {
    document.querySelectorAll("[data-tab]").forEach((item) => item.classList.toggle("is-active", item === button));
    document.querySelectorAll(".import-panel").forEach((panel) => panel.classList.toggle("is-hidden", panel.dataset.panel !== button.dataset.tab));
    });
  });

  bindMarqueeSelection();
}

/**
 * 程序化给设置表单里的控件赋值，并**手动惊动一次自动保存**（v1.3.18）。
 *
 * 自动保存（`input` / `focusout` / `change` 三处监听）只认键盘、鼠标产生的事件，
 * 而「选择目录」「导入 Cookie 文件」「恢复默认镜像」这类是把 value 直接写进去的 ——
 * 不补这一步，用户看着框里已经有值了，关掉设置却什么都没存。
 * 用户 2026-10-15 报的「预览版 / 完整版文件夹没有自动保存」就是这个：早期入口
 * （恢复默认镜像）记得自己催一下，后来加的几处全漏了 —— 所以统一走这里，别再各写各的。
 *
 * 只惊动设置表单里的控件：作者弹窗、导入弹窗里那些同名控件不在表单内，照旧不碰。
 * 返回是否真的惊动了（表单外的控件返回 false）。
 */
function applySettingsValue(input, value) {
  if (!input) return false;
  input.value = value;
  const form = input.closest("#settings-form");
  if (!form) return false;
  state.settingsDirty = true;
  input.dispatchEvent(new Event("change", { bubbles: true }));
  return true;
}

async function pickPath(field, directory, extensions) {
  const path = await open({ directory, multiple: false, filters: extensions ? [{ name: "文件", extensions }] : undefined });
  if (!path) return;
  applySettingsValue(document.querySelector(`[name="${field}"]`), path);
}

async function syncAuthorProfile() {
  const form = document.querySelector("#author-form");
  const values = Object.fromEntries(new FormData(form).entries());
  if (!values.homepage) throw new Error("请先填写 Pixiv 作者主页。");
  // 同步会重开这个表单（后端会把名称/主页/头像回填），先把还没保存的别名记下来，避免被清掉
  const pendingAliases = authorAliases().join("|");
  const controls = document.querySelectorAll("#author-form input, #author-form textarea, #author-form button, .modal-footer button");
  controls.forEach((control) => { control.disabled = true; });
  const button = document.querySelector('[data-action="sync-author-profile"]');
  button?.classList.add("is-loading");
  const previousMarkup = button?.innerHTML;
  if (button) button.textContent = "正在同步...";
  try {
    const author = await invoke("sync_pixiv_author_profile", { authorId: values.id ? Number(values.id) : null, homepage: values.homepage });
    await refreshAuthors();
    closeModal();
    authorModal({ ...author, aliases: pendingAliases });
    toast("已获取作者名称和头像，请保存作者后创建目录", "success");
  } catch (error) {
    controls.forEach((control) => { control.disabled = false; });
    button?.classList.remove("is-loading");
    if (button && previousMarkup) button.innerHTML = previousMarkup;
    throw error;
  }
}

/**
 * 「重新定位丢失的文件」（v1.2.53 第二层）。
 *
 * 换盘后目录结构被动过、前缀替换对不上时用它：让后端把您设置过的所有目录扫一遍，
 * 按**文件名**给"绑了路径但文件不在"的作品找同名文件 —— 唯一命中的列成候选，
 * 找不到或有好几处的如实报出来（不猜）。先预览，确认了再改。
 */
async function relocateLostFiles() {
  let report = null;
  try {
    report = await invoke("relocate_lost_files", { apply: false });
  } catch (error) {
    toast(`扫描失败：${error}`, "error");
    return;
  }
  if (!report) return;
  if (!report.lost) { toast("没有丢失的文件，不用重定位", "success"); return; }
  if (!report.matched.length) {
    toast(`扫了 ${report.roots} 个目录，${report.lost} 条丢失的记录里没找到能唯一对上的同名文件`, "info");
    return;
  }
  const rows = report.matched.slice(0, 30).map((item) => `<div class="group-item"><div class="group-file"><span class="group-file-main"><span class="group-file-name" title="${escapeHtml(item.from)}">${escapeHtml(item.title)}</span></span><span class="group-file-hint">${item.kind === "preview" ? "预览版" : "完整版"}</span></div><div class="group-options"><span class="read-only-note">${escapeHtml(item.to)}</span></div></div>`).join("");
  const more = report.matched.length > 30 ? `<p class="match-note">还有 ${report.matched.length - 30} 条没列出来，确认后会一起改。</p>` : "";
  showModal(modal("重新定位丢失的文件",
    `<p class="match-note">扫了 <b>${report.roots}</b> 个目录，全库有 <b>${report.lost}</b> 条记录的文件不在原位置；其中 <b>${report.matched.length}</b> 条能按文件名唯一对上，准备改成下面这些新路径。<br>另有 ${report.unmatched} 条没找到同名文件、${report.ambiguous} 条同名文件不止一处（这两类都不动，免得改错）。</p>
     <div class="match-list">${rows}</div>${more}`,
    `<span class="footer-spacer"></span><button class="quiet-button" data-action="close-modal">先不改</button><button class="primary-button" data-action="relocate-lost-files-apply">确认修改这 ${report.matched.length} 条</button>`,
    "is-wide"));
}

async function applyRelocateLostFiles() {
  try {
    const report = await invoke("relocate_lost_files", { apply: true });
    closeModal();
    // 就地刷新当前列表 + 重画（和别的"批量改路径"的收尾一致）
    await refreshVisibleList();
    render();
    toast(`已重新定位 ${report?.applied || 0} 条；另有 ${report?.unmatched || 0} 条没找到、${report?.ambiguous || 0} 条有重名`, "success");
  } catch (error) {
    toast(`重定位失败：${error}`, "error");
  }
}

async function scanPreview() {
  if (!state.activeAuthor.previewDir) {
    const path = await open({ directory: true, multiple: false });
    if (!path) return;
    state.activeAuthor = await invoke("update_author_path", { authorId: state.activeAuthor.id, field: "preview", path });
  }
  const result = await invoke("scan_preview", { authorId: state.activeAuthor.id });
  await refreshWorks();
  if (result.createdCount || result.boundCount || result.ambiguousCount || result.skippedFullCount) {
    const details = [];
    if (result.createdCount) details.push(`新增作品 ${result.createdCount} 个`);
    if (result.boundCount) details.push(`新增关联 ${result.boundCount} 个`);
    if (result.ambiguousCount) details.push(`${result.ambiguousCount} 个同分候选未自动关联`);
    // v1.2.100：这些是"已经是完整版所以没绑预览版"的 —— 不说一声用户会以为漏绑了
    if (result.skippedFullCount) details.push(`${result.skippedFullCount} 个已经是完整版、跳过`);
    toast(details.join("；"), result.ambiguousCount || result.skippedFullCount ? "info" : "success");
  }
  else toast("未找到可匹配的预览版内容或封面，请检查名称与目录第一层文件", "info");
  await refreshActiveAuthor();
  render();
}

// 自动匹配：authorId 为空＝全库匹配；传入作者 id 时只在这位作者的作品里匹配
async function autoGroupPurchasedFiles(authorId = null, authorName = "", mode = "title") {
  const scope = authorId ? `「${authorName}」的作品` : "全部作者的作品";
  const byCharacter = mode === "character";
  try {
    const result = await invoke("auto_group_purchased_files", { authorId, mode });
    const unknownGroups = result.unknownAuthorGroups || [];
    const unknownCount = unknownGroups.reduce((sum, group) => sum + group.files.length, 0);
    const unknownNote = unknownCount ? `，${unknownCount} 个文件的作者不在作者库里` : "";
    if (result.manualSelections.length > 0) {
      const movedNote = byCharacter
        ? `按角色在${scope}中找到 ${result.manualSelections.length} 个文件需要您确认（按角色匹配不会自动移动文件）`
        : `已在${scope}中自动移动 ${result.autoMovedCount} 个文件，${result.manualSelections.length} 个文件需要手动选择`;
      toast(`${movedNote}${unknownNote}`, "info");
      showManualGroupSelections(result.manualSelections, unknownGroups, mode, Boolean(authorId));
    } else if (unknownCount) {
      toast(`没有需要分组的文件，${unknownCount} 个文件的作者不在作者库里`, "info");
      showManualGroupSelections([], unknownGroups, mode, Boolean(authorId));
    } else if (result.autoMovedCount > 0) {
      toast(`已在${scope}中自动移动 ${result.autoMovedCount} 个文件到对应作者文件夹`, "success");
    } else {
      toast(byCharacter ? "没有角色的名字能对上，换个方式或用「匹配标题」试试" : "没有找到需要分组的文件", "info");
    }
    await refreshAuthors();
    // v1.3.10：这条路会从 作者库 / 作者作品库 / 所有作品 / 散篇页 多处发起 ——
    // 得把**发起页**的数据也刷掉，否则卡片上的「完整版」角标要等切页重进才出现
    //（用户 2026-10-14：「用作品库的『关联完整版』关联后，没有显示完整版的图标 —— 退出重进才有」）。
    if (state.homeView === "stray") { await refreshStray(); await refreshStrayWorks(); }
    else if (state.homeView === "allWorks") await refreshAllWorks();
    else if (state.activeAuthor) { await refreshWorks(); await refreshActiveAuthor(); }
    render();
    fillWordCountsInBackground(true); // 自动移动/绑定后文件路径变了，字数要当场补上
  } catch (error) {
    toast(`自动匹配失败: ${error}`, "error");
  }
}

// 指定作者自动匹配：先选作者，再只在这位作者的作品里匹配文件名
function autoGroupAuthorPicker() {
  if (!state.authors.length) { toast("还没有作者，请先新增作者", "info"); return; }
  // 「散篇」放最上面（v1.2.41 用户要求）：选中后只在散篇的作品里匹配。
  // 值用 -1 这个哨兵（作者主键都是正数）—— 后端认它，把参与匹配的作者收窄到 stray=1 的那批。
  const strayWorks = Number((state.straySummary || {}).workCount) || 0;
  const strayAuthors = Number((state.straySummary || {}).authorCount) || 0;
  const strayOption = strayWorks
    ? `<option value="-1">散篇（${strayAuthors} 位作者 · ${strayWorks} 篇作品）</option>`
    : "";
  // 融合出来的作者按组内账号的目录走（v1.3.63）：自己没有 purchasedDir 也算可用，
  // 更不该再提示「未绑定完整版文件夹」。被并进去的账号不出现在这个下拉里 ——
  // 它们的作品已经归到融合体名下，选它们只会匹配到空集合。
  const candidates = state.authors.filter((author) => !author.mergedInto);
  const canMatch = (author) => Boolean(author.purchasedDir) || Number(author.accounts) > 0;
  const options = strayOption + candidates.map((author) => {
    const usable = canMatch(author);
    return `<option value="${author.id}" ${usable ? "" : "disabled"}>${escapeHtml(author.name)}（${author.workCount} 个作品${usable ? "" : " · 未绑定完整版文件夹"}）</option>`;
  }).join("");
  const usableCount = candidates.filter(canMatch).length;
  showModal(modal("指定作者自动匹配",
    `<p class="match-note">只在选中的这位作者的作品里做文件名匹配，其他作者的作品一律不参与。适合"某位作者的书正好混在一起、想单独归档"的情况。</p>
     <label class="match-row"><span>搜索作者</span><input id="auto-group-author-search" type="search" placeholder="打几个字过滤，名字里含这几个字才留下" autocomplete="off"></label>
     <label class="match-row"><span>选择作者</span><select id="auto-group-author">${options}</select></label>
     <p class="read-only-note">共 ${usableCount} 位作者可参与匹配；融合出来的作者按组内账号的完整版目录走。匹配范围仍是设置里的「完整版自动匹配文件夹」。</p>`,
    `<button class="quiet-button" data-action="close-modal">取消</button>
     <button class="primary-button" data-action="confirm-auto-group-author" ${usableCount ? "" : "disabled"}>开始分组</button>`
  ));
  // 输入即过滤（v1.2.52 用户要求：作者太多，列表得能搜）。
  // 「散篇」那一项永远留着 —— 它不是作者名，搜不着才怪。
  const search = document.querySelector("#auto-group-author-search");
  const select = document.querySelector("#auto-group-author");
  search?.addEventListener("input", () => {
    const keyword = search.value.trim().toLowerCase();
    let firstVisible = null;
    [...select.options].forEach((option) => {
      const hit = option.value === "-1" || !keyword || option.textContent.toLowerCase().includes(keyword);
      option.hidden = !hit;
      if (hit && !firstVisible && !option.disabled) firstVisible = option;
    });
    // 当前选中的被过滤掉了就跳到第一个可见的，免得"列表变了、选的还是看不见的那个"
    if (select.selectedOptions[0]?.hidden && firstVisible) select.value = firstVisible.value;
  });
}

async function confirmAutoGroupAuthor() {
  const select = document.querySelector("#auto-group-author");
  if (!select) return;
  const authorId = Number(select.value);
  // -1 = 散篇：它不是一个真实作者，别去 state.authors 里找（v1.2.41）
  const authorName = authorId === -1 ? "散篇" : state.authors.find((item) => item.id === authorId)?.name;
  if (!authorName) { toast("请选择要分组的作者", "info"); return; }
  closeModal();
  pickMatchMode({ action: "auto-group", authorId, authorName }, "指定作者自动匹配", `先选择用哪种方式在「${escapeHtml(authorName)}」的作品里匹配，然后再开始匹配。`);
}

function toggleBulkMode() {
  state.bulkMode = !state.bulkMode;
  state.selectedWorkIds.clear();
  render();
}

/** 作者库的批量条（v1.3.18）：和作品库那条同一个形状，只是口径从「已选 N 篇」换成「已选 N 位」。 */
function authorBulkBar(authors) {
  const count = state.selectedAuthorIds.size;
  const disabled = count ? "" : "disabled";
  const allSelected = authors.length > 0 && authors.every((author) => state.selectedAuthorIds.has(author.id));
  return `<section class="bulk-bar" aria-label="作者批量操作">
      <div class="bulk-bar-group is-lead">
        <strong class="bulk-count">已选 ${count} 位</strong>
        <button class="quiet-button" data-action="author-select-all" ${authors.length ? "" : "disabled"}>${allSelected ? "取消全选" : "全选本页"}</button>
        <button class="quiet-button" data-action="author-bulk-mode">退出批量</button>
      </div>
      <div class="bulk-bar-group"><span class="bulk-bar-label">导出</span><button class="bulk-button" data-action="export-share-package" title="把勾选作者名下的全部作品打成一个 zip（含正文与封面，不含收藏 / 评分 / 笔记这些私人记录）" ${disabled}>导出分享包</button></div>
      <div class="bulk-bar-group"><span class="bulk-bar-label">融合</span><button class="bulk-button" data-action="author-merge" title="把勾选的几个账号合成一位作者（至少 2 个）：主页并排显示，作品合到一起，重复的自动隐藏" ${count >= 2 ? "" : "disabled"}>融合为一位作者</button></div>
    </section>`;
}

/**
 * 融合作者的主页列（v1.3.61）：一个账号一个链接，并排显示，各自带同步状态与销号标记。
 * 没融合过的作者走老样子，只显示那个单主页。
 */
function authorHomepageLinks(author) {
  const accounts = (state.authorAccounts || []).filter((account) => String(account.homepage || "").trim());
  if (!accounts.length) {
    if (!author.homepage) return "";
    return `<button class="homepage-link" title="打开作者主页：${escapeHtml(author.homepage)}" data-action="open-external-url" data-url="${escapeHtml(author.homepage)}">${icon("link", 13)}<span>作者主页</span></button>`;
  }
  const links = accounts.map((account, index) => {
    const label = accounts.length > 1 ? `主页 ${index + 1}` : "作者主页";
    const missing = String(account.missingSince || "").trim() ? "（已销号）" : "";
    const sync = account.lastSyncAt ? `同步于 ${syncLabel(account.lastSyncAt)}` : "还没同步过";
    const tip = `${account.name} · ${sync}${missing ? " · Pixiv 上找不到这个主页" : ""}`;
    return `<button class="homepage-link" title="${escapeHtml(tip)}" data-action="open-external-url" data-url="${escapeHtml(account.homepage)}">${icon("link", 13)}<span>${label}${missing}</span></button>`;
  }).join("");
  return `<span class="account-links">${links}</span>`;
}

/** 作者库顶栏的「作者融合」：进批量选择态，让用户去勾要合并的账号。 */
function startAuthorMerge() {
  state.authorBulkMode = true;
  state.selectedAuthorIds.clear();
  render();
  toast("勾选要合并成同一个人的几个账号，再点下面的「融合为一位作者」", "info", 6000);
}

/** 融合弹窗：只问新作者名字。下载落点按各账号自己的目录走，这里不再选（用户 2026-11-25）。 */
function openAuthorMergeDialog() {
  const ids = [...state.selectedAuthorIds];
  if (ids.length < 2) {
    toast("至少勾 2 个账号才能融合", "info");
    return;
  }
  const members = state.authors.filter((author) => ids.includes(author.id));
  const names = members.map((author) => escapeHtml(author.name)).join("、");
  const body = `
    <p class="confirm-copy">${names} 会合并成一位新作者：主页并排显示、作品合到一起。同名重复的自动隐藏（留完整版，其次留发布日期最新的那篇）。原来的账号不删，随时能在作者作品库里「撤销融合」。</p>
    <div class="form-stack">
      <label class="form-field"><span>新作者名称</span><input id="merge-author-name" type="text" value="${escapeHtml(members[0]?.name || "")}" autocomplete="off"></label>
    </div>`;
  showModal(modal("融合为一位作者", body, `<button class="quiet-button" data-action="close-modal">取消</button><button class="primary-button" data-action="author-merge-confirm">融合</button>`));
}

async function confirmAuthorMerge() {
  const name = String(document.querySelector("#merge-author-name")?.value || "").trim();
  if (!name) {
    toast("先给新作者起个名字", "info");
    return;
  }
  const memberIds = [...state.selectedAuthorIds];
  try {
    const result = await invoke("merge_authors", { name, memberIds });
    closeModal();
    state.authorBulkMode = false;
    state.selectedAuthorIds.clear();
    state.authorQuery = "";
    await refreshAuthors();
    render();
    const hidden = Number(result.hiddenDuplicates) || 0;
    toast(`已融合为「${name}」：${result.accounts} 个账号、${result.worksMoved} 篇作品${hidden ? `，隐藏了 ${hidden} 篇重复` : ""}`, "success", 7000);
  } catch (error) {
    toast(`融合失败：${error}`, "error", 6000);
  }
}

/** 撤销融合：作品按来源还回去、成员行解绑、这位新作者本身删掉。 */
function unmergeAuthorDialog() {
  const author = state.activeAuthor;
  if (!author) return;
  confirmAction(
    "确认撤销融合",
    `「${author.name}」会拆回原来的 ${author.accounts} 个账号：作品按来源还回去，这位新作者本身删掉，隐藏的重复作品一并恢复。`,
    "撤销融合",
    async () => {
      try {
        await invoke("unmerge_author", { authorId: author.id });
        state.activeAuthor = null;
        state.homeView = "authors";
        state.authorAccounts = [];
        await refreshAuthors();
        render();
        toast("已撤销融合", "success");
      } catch (error) {
        toast(`撤销失败：${error}`, "error", 6000);
      }
    },
  );
}

/** 重复作品待裁决（v1.3.61）：同名 / 相似的分组，逐组选留哪一篇。 */
async function openDuplicateReview() {
  const author = state.activeAuthor;
  if (!author) return;
  try {
    const report = await invoke("scan_author_duplicates", { authorId: author.id });
    state.dupReport = report;
    renderDuplicateReview();
  } catch (error) {
    toast(`检查失败：${error}`, "error", 6000);
  }
}

function dupReviewGroups() {
  const report = state.dupReport;
  return [...(report?.exact || []), ...(report?.similar || [])];
}

function renderDuplicateReview() {
  const report = state.dupReport;
  const groups = dupReviewGroups();
  if (!groups.length) {
    toast("没有发现完全同名或高度相似的作品", "info");
    return;
  }
  const groupHtml = groups.map((group, index) => {
    const kindLabel = group.kind === "exact" ? "完全同名 · 都是完整版" : `相似 ≥ ${report.threshold}%`;
    const items = group.items.map((item) => `
      <label class="dup-item${item.hidden ? " is-hidden" : ""}">
        <input type="checkbox" name="dup-group-${index}" value="${item.workId}" ${item.hidden ? "" : "checked"}>
        <span class="dup-title" title="${escapeHtml(item.title || "")}">${escapeHtml(item.title || "（无标题）")}</span>
        <span class="dup-meta">${item.hasFull ? "完整版" : "预览版"}${item.releaseDate ? ` · ${escapeHtml(item.releaseDate)}` : ""}${item.imageCount ? ` · ${item.imageCount} 图` : ""}${item.originAuthorName ? ` · ${escapeHtml(item.originAuthorName)}` : ""}${item.hidden ? " · 已隐藏" : ""}</span>
      </label>`).join("");
    return `<section class="dup-group" data-dup-group="${index}">
      <header><strong title="${escapeHtml(group.title || "")}">${escapeHtml(group.title || "（无标题）")}</strong><span class="import-faint">${kindLabel} · ${group.items.length} 篇</span></header>
      ${items}
    </section>`;
  }).join("");
  showModal(modal(
    "检查重复作品",
    `<p class="confirm-copy">勾上要保留的篇目，可以多篇；没勾的会被隐藏 —— 隐藏的不出现在列表、搜索、计数和导出里。整组都不勾会跳过不动它。之后想找回来，去设置里打开「显示已隐藏的重复作品」。</p><div class="dup-list">${groupHtml}</div>`,
    `<button class="quiet-button" data-action="close-modal">关闭</button><button class="primary-button" data-action="dup-apply">应用选择</button>`,
    "is-wide",
  ));
}

async function applyDuplicateReview() {
  const groups = dupReviewGroups();
  let changed = 0;
  let skipped = 0;
  for (let index = 0; index < groups.length; index += 1) {
    const picked = Array.from(document.querySelectorAll(`input[name="dup-group-${index}"]:checked`)).map((input) => Number(input.value));
    if (!picked.length) {
      skipped += 1;
      continue;
    }
    try {
      await invoke("resolve_duplicate_pick", {
        workIds: groups[index].items.map((item) => item.workId),
        keepWorkIds: picked,
      });
      changed += 1;
    } catch (error) {
      toast(`第 ${index + 1} 组没存上：${error}`, "error");
    }
  }
  closeModal();
  await refreshWorks();
  render();
  const tail = skipped ? `（${skipped} 组没勾任何一篇，原样保留）` : "";
  toast(changed ? `已处理 ${changed} 组${tail}` : "没有改动", changed ? "success" : "info");
}

/**
 * 进 / 出作者库的批量选择。两头都清一次选择 ——
 * 留着上次的勾选只会让人莫名导出多出来的作者。
 */
function toggleAuthorBulkMode() {
  state.authorBulkMode = !state.authorBulkMode;
  state.selectedAuthorIds.clear();
  render();
}

function toggleAuthorSelection(authorId) {
  if (state.selectedAuthorIds.has(authorId)) state.selectedAuthorIds.delete(authorId);
  else state.selectedAuthorIds.add(authorId);
  render();
}

/** 「全选本页」只勾当前可见的作者（搜索 / 只看收藏都算），和作品库那条同规矩。 */
function toggleSelectAllAuthors() {
  const query = state.authorQuery.trim().toLowerCase();
  const authors = state.authors.filter((author) => !author.stray && !author.mergedInto && (!state.authorsStarredOnly || author.starred) && authorMatchesQuery(author, query));
  const allSelected = authors.length > 0 && authors.every((author) => state.selectedAuthorIds.has(author.id));
  if (allSelected) state.selectedAuthorIds.clear();
  else authors.forEach((author) => state.selectedAuthorIds.add(author.id));
  render();
}

/**
 * 导出作品分享包（v1.3.18）：作品库勾作品 / 作者库勾作者两个入口共用这一条。
 *
 * 进度走右下角那套浮层（和同步、批量下载共用一个位置）—— 后端边写包边发
 * `export-package-progress`，前端只更新浮层，不重绘主界面。
 * 落盘位置由后端定（exe 旁边），存完自动打开那个目录。
 */
async function exportSharePackage() {
  const workIds = [...state.selectedWorkIds];
  const authorIds = [...state.selectedAuthorIds];
  if (!workIds.length && !authorIds.length) {
    toast("先勾选要导出的作品或作者", "info");
    return;
  }
  // 浮层是共用的，别把正在跑的同步顶掉
  if (state.syncTask) {
    toast("有任务正在进行，请等它结束或先终止", "info");
    return;
  }
  // 二次确认（用户 2026-10-15 要求）：导出会写文件、还会自动开资源管理器，误点一下就有动静。
  // 要导多少先算好写进文案，让人点之前心里有数。
  const what = workIds.length ? `${workIds.length} 篇作品` : `${authorIds.length} 位作者名下的全部作品`;
  confirmAction(
    "确认导出分享包",
    `将导出${what}，打包成一个 zip 存到软件所在的文件夹（同名自动加序号），完成后自动打开那个目录。分享包只带正文和封面，不带收藏、评分、笔记这些私人记录。`,
    "导出",
    () => runExportSharePackage(workIds, authorIds),
  );
}

/**
 * 作者作品库顶栏的「导出分享包」（v1.3.59 用户要求）：不用先勾选，直接导这位作者的全部作品。
 *
 * 后端 `author_ids` 那条通道本来就是「按作者展开成他名下所有作品」，所以这里只是把
 * 「先勾作者再导」简化成「站在这页直接导」。
 * 三处必须在文案里说清：导的是**全部**作品、和当前筛选无关、没绑定文件的会被跳过。
 */
async function exportAuthorSharePackage() {
  const author = state.activeAuthor;
  if (!author) return;
  if (state.syncTask) {
    toast("有任务正在进行，请等它结束或先终止", "info");
    return;
  }
  const total = Number(author.workCount) || 0;
  if (!total) {
    toast("这位作者名下还没有作品", "info");
    return;
  }
  confirmAction(
    "确认导出分享包",
    `将导出「${author.name}」名下的全部 ${total} 篇作品 —— 是这个作者的全部作品，和这页当前的搜索、筛选、排序、系列折叠都没有关系。`
      + `打包成一个 zip 存到软件所在的文件夹（同名自动加序号），完成后自动打开那个目录；没有绑定文件的篇目会被跳过，结果里会报篇数。`
      + `分享包只带正文和封面，不带收藏、评分、笔记这些私人记录。`,
    "导出",
    () => runExportSharePackage([], [author.id]),
  );
}

/**
 * 真正干活的那半（确认之后才到这儿）。
 * 进来时两份 id 列表已经定死 —— 确认框开着的时候列表被遮住翻不了，
 * 不会出现「确认的和实际导出的是两批」。
 */
async function runExportSharePackage(workIds, authorIds) {
  state.syncTask = {
    kind: "share",
    label: "正在导出分享包",
    title: "正在准备…",
    current: 0,
    total: workIds.length + authorIds.length,
    cancelAction: "hide-share-progress",
    cancelText: "隐藏进度",
  };
  render();
  const unlisten = await listenExportPackageProgress((event) => {
    const { total = 0, current = 0, title = "" } = event.payload || {};
    if (!state.syncTask) return;
    state.syncTask.total = total;
    state.syncTask.current = current;
    state.syncTask.title = title;
    updateSyncFloater();
  });
  let result;
  try {
    result = await invoke("export_works_package", { workIds, authorIds });
  } catch (error) {
    unlisten();
    state.syncTask = null;
    render();
    toast(`导出失败：${error}`, "error");
    return;
  }
  unlisten();
  state.syncTask = null;
  // 导出完就退出批量、清空勾选：不留一屏还亮着的勾，也免得不小心又导一遍
  state.bulkMode = false;
  state.authorBulkMode = false;
  state.selectedWorkIds.clear();
  state.selectedAuthorIds.clear();
  render();
  const skippedNote = result.skipped ? `，${result.skipped} 篇没有绑定文件、没东西可带` : "";
  toast(`已导出 ${result.works} 篇作品（${result.authors} 位作者）${skippedNote}：${result.path}`, skippedNote ? "info" : "success");
  // 存完把所在目录打开（拿不到就当没这回事，别让提示盖住成功）
  try {
    await invoke("open_local_path", { path: result.path, parent: true });
  } catch {
    /* 打开目录失败不影响导出结果 */
  }
}

/** 订阅导出进度。浏览器预览里没有 Tauri 事件系统，订阅失败就退化成「没有进度条」。 */
async function listenExportPackageProgress(handler) {
  try {
    return await listen("export-package-progress", handler);
  } catch {
    return () => {};
  }
}

/**
 * 导入数据（v1.3.18）：一个入口吃三种 —— 分享包 zip / 已解压的分享包文件夹 / 整库备份 .db。
 * 分类、判重、目录校验全在后端；前端只负责挑路径 + 把结果翻成人话。
 */
async function runImportData(path) {
  if (!path) return;
  // 整库备份是「覆盖」：先让用户点头再动手。分享包是合并，但要先挑作者（v1.3.59）。
  if (/\.db$/i.test(path)) {
    confirmAction(
      "确认导入整库备份",
      "这是整库备份文件，导入会用它的内容覆盖当前资料库（作品记录、绑定关系、设置都会被替换）。硬盘上的作品文件不动。",
      "覆盖导入",
      async () => { await doImportData(path); },
    );
    return;
  }
  await openShareImportPicker(path);
}

async function doImportData(path) {
  let result;
  try {
    result = await invoke("import_data", { path });
  } catch (error) {
    toast(`导入失败：${error}`, "error");
    return;
  }
  if (result.kind === "library") {
    state.activeAuthor = null;
    state.homeView = "authors";
    render();
    toast("整库备份已导入，重启软件后生效", "success");
    return;
  }
  await refreshAuthors();
  await refreshWorks().catch(() => {});
  render();
  toast(`导入完成：${importResultText(result)}`, "success");
}

/** 散篇在导入面板里汇总成一行：勾这一行 = 勾上包里所有散篇作者。 */
const SHARE_STRAY_KEY = "__stray__";

/** 把导入结果翻成一句话（分享包与整库备份共用）。 */
function importResultText(result) {
  const parts = [];
  if (result.authorsCreated) parts.push(`新增作者 ${result.authorsCreated} 位`);
  if (result.worksAdded) parts.push(`新增作品 ${result.worksAdded} 篇`);
  if (result.worksUpgraded) parts.push(`升级为完整版 ${result.worksUpgraded} 篇`);
  if (result.worksSkipped) parts.push(`跳过 ${result.worksSkipped} 篇`);
  return parts.length ? parts.join("，") : "包里没有需要新增的作品";
}

/**
 * 导入分享包第一步（v1.3.59）：先把包解开读清单，让用户挑作者 —— 这一步**不写库**。
 * 解包目录随 inspect 一起返回，选完直接拿它导入，不会为了导一遍再解一遍。
 */
async function openShareImportPicker(path) {
  let inspected;
  try {
    inspected = await invoke("inspect_works_package", { path });
  } catch (error) {
    toast(`读不了这个分享包：${error}`, "error");
    return;
  }
  if (!inspected?.authors?.length) {
    toast("这个包里没有任何作品，没什么可导入的", "info");
    return;
  }
  state.pendingShareImport = inspected;
  shareImportModal(inspected);
}

/** 作者选择面板：一行一位作者，散篇汇总成单独一行，默认全选。 */
function shareImportModal(inspected) {
  const strayAuthors = inspected.authors.filter((item) => item.stray);
  const strayWorks = strayAuthors.reduce((sum, item) => sum + item.works, 0);
  const rows = inspected.authors
    .filter((item) => !item.stray)
    .map((item) => `<label class="import-row"><input type="checkbox" data-share-pick data-share-key="${escapeHtml(item.name)}" data-share-works="${item.works}" checked><span class="import-row-main"><strong>${escapeHtml(item.name)}</strong></span><span class="import-faint">${item.works} 篇</span></label>`)
    .join("");
  // 散篇的作者名可能一堆（有的没有正式名字），逐个列会把面板撑爆 —— 汇总成一行，勾它就是全勾
  const strayRow = strayAuthors.length
    ? `<label class="import-row"><input type="checkbox" data-share-pick data-share-key="${SHARE_STRAY_KEY}" data-share-works="${strayWorks}" checked><span class="import-row-main"><strong>散篇</strong></span><span class="import-faint">${strayAuthors.length} 位作者 · ${strayWorks} 篇</span></label>`
    : "";
  const sourceName = String(inspected.source || "").split(/[\\/]/).pop() || "";
  const summary = `包里共 <strong>${inspected.works}</strong> 篇作品、<strong>${inspected.authors.length}</strong> 位作者。只有勾上的作者才会导入；本地已有的作品会跳过或升级成完整版，不会重复。`;
  showModal(modal(
    "导入分享包",
    `<p class="import-folder">${icon("folder", 15)}<span>${escapeHtml(sourceName)}</span></p><p class="import-summary">${summary}</p><div class="import-rows" id="share-import-rows">${strayRow}${rows}</div>`,
    `<button class="quiet-button" data-action="share-import-cancel">取消</button><span class="footer-spacer"></span><button class="quiet-button" data-action="share-import-toggle-all" data-checked="true">全选</button><button class="quiet-button" data-action="share-import-toggle-all" data-checked="false">全不选</button><button class="primary-button" data-action="share-import-confirm">导入选中项</button>`,
    "is-wide",
  ));
  document.querySelector("#share-import-rows")?.addEventListener("change", syncShareImportCount);
  syncShareImportCount();
}

/** 面板底部的「导入选中项（N 篇）」跟着勾选实时变 —— 全不选时禁用。 */
function syncShareImportCount() {
  let picked = 0;
  document.querySelectorAll("[data-share-pick]:checked").forEach((box) => {
    picked += Number(box.dataset.shareWorks) || 0;
  });
  const confirmButton = document.querySelector('[data-action="share-import-confirm"]');
  if (!confirmButton) return;
  confirmButton.textContent = picked ? `导入选中项（${picked} 篇）` : "导入选中项";
  confirmButton.disabled = !picked;
}

/** 面板里点「导入选中项」：把勾到的作者名收集起来交后端（散篇那行展开成多个名字）。 */
async function confirmShareImport() {
  const inspected = state.pendingShareImport;
  if (!inspected) return;
  const authors = [];
  document.querySelectorAll("[data-share-pick]").forEach((box) => {
    if (!box.checked) return;
    const key = box.dataset.shareKey;
    if (key === SHARE_STRAY_KEY) {
      inspected.authors.filter((item) => item.stray).forEach((item) => authors.push(item.name));
    } else if (key) {
      authors.push(key);
    }
  });
  if (!authors.length) {
    toast("一位作者都没勾", "info");
    return;
  }
  closeModal();
  state.pendingShareImport = null;
  await runShareImport(inspected, authors);
}

/** 真正导入：走 inspect 解好的那个目录，勾完不再解第二遍。 */
async function runShareImport(inspected, authors) {
  state.syncTask = {
    kind: "import",
    label: "正在导入分享包",
    title: "正在准备…",
    current: 0,
    total: 0,
    cancelAction: "hide-share-progress",
    cancelText: "隐藏进度",
  };
  render();
  const unlisten = await listenImportPackageProgress((event) => {
    const { total = 0, current = 0, title = "" } = event.payload || {};
    if (!state.syncTask) return;
    state.syncTask.total = total;
    state.syncTask.current = current;
    state.syncTask.title = title;
    updateSyncFloater();
  });
  let result;
  try {
    result = await invoke("import_works_package_selected", {
      root: inspected.root,
      authors,
      cleanup: Boolean(inspected.ephemeral),
    });
  } catch (error) {
    unlisten();
    state.syncTask = null;
    render();
    toast(`导入失败：${error}`, "error");
    return;
  }
  unlisten();
  state.syncTask = null;
  await refreshAuthors();
  await refreshWorks().catch(() => {});
  render();
  toast(`导入完成：${importResultText(result)}`, "success");
}

/** 订阅导入进度；浏览器预览没有事件系统，退化成「没有进度」。 */
async function listenImportPackageProgress(handler) {
  try {
    return await listen("import-package-progress", handler);
  } catch {
    return () => {};
  }
}

/** 导入区点一下：选作品的分享包 .zip。
 *
 * 整库备份走上面那个「导入设置和数据」按钮；**解压出来的文件夹请拖进来** ——
 * 系统的文件选择框一次只能选"文件"或"文件夹"其中一种，用一个按钮兼顾不了（v1.3.31 用户定）。
 */
async function pickImportDataFile() {
  const path = await askOpenPath({
    multiple: false,
    directory: false,
    filters: [{ name: "作品分享包", extensions: ["zip"] }],
  });
  if (!path) return;
  await runImportData(path);
}

/**
 * 批量操作条（v1.2.1）。
 * 原来是把十几个长得一模一样的按钮一股脑塞进顶栏、每个后面还挂个「（N）」，
 * 挤成两行完全看不出分类。现在拆成独立一条：左边只报一次「已选 N 篇」，
 * 其余按 版本 / 整理 / 文件 / 输出 分组、每组带个小标题，扫一眼就知道该点哪儿。
 */
function bulkBar(works) {
  const count = state.selectedWorkIds.size;
  const disabled = count ? "" : "disabled";
  const allSelected = works.length > 0 && works.every((work) => state.selectedWorkIds.has(work.id));
  const group = (label, buttons) => `<div class="bulk-bar-group"><span class="bulk-bar-label">${label}</span>${buttons}</div>`;
  // 「散篇」这一组只在散篇页出现（v1.2.34）：勾选作品所属作者去重后转正。
  // 读的是 state.strayWorks ∩ 已选，和「已选 N 篇」各自独立，但都被同一份选择驱动。
  const promotePicked = state.homeView === "stray" ? state.strayWorks.filter((work) => state.selectedWorkIds.has(work.id)) : [];
  const promoteAuthors = new Set(promotePicked.map((work) => work.authorId)).size;
  const promoteGroup = state.homeView === "stray"
    ? `<div class="bulk-bar-group"><span class="bulk-bar-label">散篇</span><button class="bulk-button is-promote" data-action="promote-stray-selected" ${disabled}>转正 ${promoteAuthors} 位作者</button></div>`
    : "";
  return `
    <section class="bulk-bar" aria-label="批量操作">
      <div class="bulk-bar-group is-lead">
        <strong class="bulk-count">已选 ${count} 篇</strong>
        <button class="quiet-button" data-action="select-all" ${works.length ? "" : "disabled"}>${allSelected ? "取消全选" : "全选本页"}</button>
        <button class="quiet-button" data-action="bulk-mode">退出批量</button>
      </div>
      ${promoteGroup}
      ${group("版本", `<button class="bulk-button" data-action="copy-selected-full" ${disabled}>设为完整版</button><button class="bulk-button" data-action="set-images-selected" ${disabled}>设为带图版</button>`)}
      ${group("整理", `<button class="bulk-button" data-action="bulk-read-state" data-read-state="2" ${disabled}>设已读</button><button class="bulk-button" data-action="bulk-read-state" data-read-state="0" ${disabled}>设未读</button><button class="bulk-button" data-action="bulk-rating-modal" ${disabled}>设评分</button><button class="bulk-button" data-action="bulk-add-collection" ${disabled}>加入收藏夹</button><button class="bulk-button" data-action="bulk-remove-collection" ${disabled}>移出收藏夹</button><button class="bulk-button" data-action="bulk-tag-modal" ${disabled}>改标签</button>`)}
      ${group("文件", `<button class="bulk-button" data-action="backfill-images" title="按设置里选的格式，给勾选的作品重新下载阅读版并绑定" ${disabled}>补下配图</button><button class="bulk-button" data-action="download-selected-reading" data-format="epub" ${disabled}>重新下载 EPUB 版</button>`)}
      ${group("输出", `<button class="bulk-button" data-action="export-selected" ${disabled}>导出清单</button><button class="bulk-button" data-action="export-share-package" title="把勾选的作品打成一个 zip（含正文与封面，不含收藏 / 评分 / 笔记这些私人记录）" ${disabled}>导出分享包</button>`)}
      <div class="bulk-bar-group is-danger"><button class="danger-button" data-action="delete-selected" ${disabled}>删除作品</button><button class="danger-button" data-action="delete-selected-files" ${disabled}>彻底删除</button></div>
    </section>`;
}

function toggleWorkSelection(workId) {
  if (state.selectedWorkIds.has(workId)) state.selectedWorkIds.delete(workId);
  else state.selectedWorkIds.add(workId);
  render();
}

function toggleSelectAll() {
  // 散篇页用「当前可见」的那份（含阅读状态 / 高级筛选），别拿没筛过的整表
  const works = state.homeView === "stray" ? strayVisibleWorks() : collapseSerialWorks(state.works);
  const areAllSelected = works.length > 0 && works.every((work) => state.selectedWorkIds.has(work.id));
  if (areAllSelected) state.selectedWorkIds.clear();
  else works.forEach((work) => state.selectedWorkIds.add(work.id));
  render();
}

// 框选时只更新卡片上的勾选角标和批量条上的计数 —— 整条重画会把正在拖的框打断。
// 批量按钮上的「（N）」在 v1.2.1 已经取消，换成批量条左边统一的「已选 N 篇」。
function syncSelectionUI() {
  document.querySelectorAll(".selection-badge").forEach((badge) => {
    const selected = state.selectedWorkIds.has(Number(badge.dataset.workId));
    badge.classList.toggle("is-selected", selected);
    badge.innerHTML = selected ? icon("check", 16) : "";
    badge.title = selected ? "取消选择" : "选择作品";
  });
  document.querySelectorAll(".bulk-count").forEach((counter) => {
    counter.textContent = `已选 ${state.selectedWorkIds.size} 篇`;
  });
}

// 框选只对「正在勾选」的列表生效，两处都算：作者作品库的批量操作、
// 待补工作台的批量标记（v1.2.9 用户报「待补那边不能像批量操作那样拖框选」）。
// 除了状态位，还要求这个网格里真的有勾选框 —— 免得上一页残留的批量状态
// 让别的列表莫名其妙也能框出一片选择。
function marqueeScope() {
  if (!state.bulkMode && !state.missingFullBulk) return null;
  const scope = document.querySelector(".works-grid");
  if (!scope || !scope.querySelector(".selection-badge")) return null;
  return scope;
}

function bindMarqueeSelection() {
  if (document.body.dataset.marqueeBound === "true") return;
  document.body.dataset.marqueeBound = "true";
  document.addEventListener("mousedown", (event) => {
    if (event.button !== 0) return;
    if (event.target.closest("button, input, select, textarea, a, .modal-layer, .side-rail, .topbar, .bulk-bar, .library-tools, .binding-bar, .empty-state, .read-only-note")) return;
    const scope = marqueeScope();
    if (!scope) return;
    event.preventDefault();
    const additive = event.ctrlKey || event.shiftKey;
    const baseSelection = new Set(state.selectedWorkIds);
    const startX = event.clientX;
    const startY = event.clientY;
    let rectEl = null;
    let moved = false;
    const onMove = (moveEvent) => {
      const x1 = Math.min(startX, moveEvent.clientX);
      const y1 = Math.min(startY, moveEvent.clientY);
      const x2 = Math.max(startX, moveEvent.clientX);
      const y2 = Math.max(startY, moveEvent.clientY);
      if (Math.abs(x2 - x1) > 4 || Math.abs(y2 - y1) > 4) {
        if (!rectEl) {
          rectEl = document.createElement("div");
          rectEl.className = "marquee-rect";
          document.body.appendChild(rectEl);
          document.body.classList.add("is-marquee");
        }
        moved = true;
        rectEl.style.left = `${x1}px`;
        rectEl.style.top = `${y1}px`;
        rectEl.style.width = `${x2 - x1}px`;
        rectEl.style.height = `${y2 - y1}px`;
        const next = new Set(additive ? baseSelection : []);
        scope.querySelectorAll(".work-card").forEach((card) => {
          const box = card.getBoundingClientRect();
          const hit = !(box.right < x1 || box.left > x2 || box.bottom < y1 || box.top > y2);
          if (hit) next.add(Number(card.dataset.workId));
        });
        state.selectedWorkIds = next;
        syncSelectionUI();
      }
    };
    const onUp = () => {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      rectEl?.remove();
      document.body.classList.remove("is-marquee");
      if (moved) {
        state.suppressCardClick = true;
        window.setTimeout(() => { state.suppressCardClick = false; }, 60);
        render();
      }
    };
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  });
}

/**
 * 判断这次 click 是不是「拖动选中文字」留下的尾巴。
 *
 * 浏览器在 mousedown / mouseup 落在同一个元素上时一定会补发 click，不管中间拖了多远 ——
 * 所以想复制标题就得先把它和真正的单击区分开。两种情形都要放过：
 *   1. 按住拖过（起止坐标差 > 4px），哪怕是反向拖回来也算；
 *   2. 双击 / 三击选中了词或整段（此时坐标没动，但选区非空）。
 * 命中就把本次 click 吃掉，选区保留，Ctrl+C 照常可用。
 */
function isCardDragClick(event, container) {
  const press = state.cardPressPoint;
  state.cardPressPoint = null;
  if (press && (Math.abs(event.clientX - press.x) > 4 || Math.abs(event.clientY - press.y) > 4)) return true;
  return Boolean(cardSelectedText(container));
}

/**
 * 单击打开文件前等的这一小会儿：让双击的「第二下」来得及把它撤销。
 * 暂设为 0＝立即打开 —— 双击目前没有额外功能，不值得为此让每次打开都慢半拍。
 * 哪天要给标题加双击行为（比如双击复制标题），把这个值调回 300 就能生效。
 */
const CARD_OPEN_DELAY = 0;

function cancelPendingCardOpen() {
  if (!state.pendingCardOpen) return;
  window.clearTimeout(state.pendingCardOpen);
  state.pendingCardOpen = 0;
}

async function runCardOpen(workId, card) {
  if (!document.contains(card)) return; // 这期间列表被重绘过，就当这次点击不作数
  try {
    await invoke("open_work", { workId });
    // 打开＝阅读状态变「在读」，卡片上那颗圆点得跟着变。
    // 待补工作台 / 系列页 / 浏览历史各有各的数据源，走统一那份才不漏
    await refreshVisibleList();
    render();
  } catch (error) { toast(String(error), "error"); }
}

/** 排队打开作品（延迟为 0 时就是直接打开） */
function queueCardOpen(workId, card) {
  cancelPendingCardOpen();
  if (CARD_OPEN_DELAY <= 0) { runCardOpen(workId, card); return; }
  state.pendingCardOpen = window.setTimeout(() => {
    state.pendingCardOpen = 0;
    runCardOpen(workId, card);
  }, CARD_OPEN_DELAY);
}

/** 这张卡片里当前选中的文字（选区折叠或落在别的元素上时返回空串） */
function cardSelectedText(card) {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed) return "";
  const text = String(selection).trim();
  if (!text) return "";
  const anchor = selection.anchorNode;
  if (anchor && card.contains(anchor)) return text;
  return "";
}

async function deleteSelectedWorks() {
  const workIds = [...state.selectedWorkIds];
  if (!workIds.length) return;
  confirmAction("确认批量删除", `将删除 ${workIds.length} 条作品记录和路径绑定，不会删除磁盘中的原始文件。`, "删除作品", async () => {
    await invoke("delete_works", { workIds });
    state.bulkMode = false; state.selectedWorkIds.clear();
    await refreshWorks(); await refreshActiveAuthor(); render();
    toast(`已删除 ${workIds.length} 条作品记录，原始文件未受影响`, "success");
  });
}

/** 批量彻底删除（v1.3.12，用户要求）：记录 + 磁盘文件（送回收站）—— 逐篇复用单篇「彻底删除」。 */
async function deleteSelectedWorksWithFiles() {
  const workIds = [...state.selectedWorkIds];
  if (!workIds.length) return;
  confirmAction(
    "确认批量彻底删除",
    `将删除这 ${workIds.length} 篇作品的记录，并把它们绑定的文件与封面送进回收站（可在系统回收站还原，不是物理删除）。正被其他作品绑着的文件会自动保留。`,
    "彻底删除",
    async () => {
      let removed = 0, recycled = 0, skippedShared = 0, failed = 0, firstError = "";
      for (const workId of workIds) {
        try {
          const result = await invoke("delete_work_with_files", { workId });
          recycled += result?.recycled || 0;
          skippedShared += result?.skippedShared || 0;
          failed += result?.failed || 0;
          removed += 1;
        } catch (error) {
          if (!firstError) firstError = String(error);
        }
      }
      state.bulkMode = false; state.selectedWorkIds.clear();
      await refreshWorks(); await refreshActiveAuthor(); render();
      const bits = [`${removed} 篇已彻底删除（${recycled} 个文件送进回收站）`];
      if (skippedShared) bits.push(`${skippedShared} 个文件还绑着其他作品、已保留`);
      if (failed) bits.push(`${failed} 个文件没能删除`);
      if (removed < workIds.length) bits.push(`${workIds.length - removed} 篇没删成${firstError ? `（${firstError}）` : ""}`);
      toast(bits.join("；"), skippedShared || failed || removed < workIds.length ? "info" : "success");
    },
  );
}

async function copySelectedToFull() {
  const workIds = [...state.selectedWorkIds];
  if (!workIds.length) return;
  const result = await invoke("copy_previews_to_purchased", { authorId: state.activeAuthor.id, workIds });
  state.bulkMode = false; state.selectedWorkIds.clear();
  await refreshWorks(); await refreshActiveAuthor(); render();
  const skipped = result.skippedCount ? `；${result.skippedCount} 条没有可用预览版，已跳过` : "";
  toast(`已把 ${result.copiedCount} 条搬到完整版目录并绑定 ${result.boundCount} 条完整版${skipped}`, result.skippedCount ? "info" : "success");
}

async function setSelectedHasImages() {
  const workIds = [...state.selectedWorkIds];
  if (!workIds.length) return;
  await invoke("set_has_images", { workIds, hasImages: true });
  state.bulkMode = false; state.selectedWorkIds.clear();
  await refreshWorks(); render();
  toast(`已将 ${workIds.length} 个作品设为带图版`, "success");
}

/* ============================ 批量操作扩展（v1.2.0） ============================ */

/** 批量设阅读状态。批量条只在作者作品库出现，所以刷新 refreshWorks 就够。 */
async function bulkSetReadState(readState) {
  const workIds = [...state.selectedWorkIds];
  if (!workIds.length) return;
  try {
    await invoke("set_works_read_state", { workIds, readState });
    state.bulkMode = false;
    state.selectedWorkIds.clear();
    await refreshWorks();
    render();
    toast(`已把 ${workIds.length} 个作品设为「${readStateLabel(readState)}」`, "success");
  } catch (error) {
    toast(String(error), "error");
  }
}

/**
 * 批量「加入收藏夹」弹窗的正文：勾选行 + 就地新建。
 * 和单篇那个收藏夹选择器同款 —— 勾上要有对号、能当场建新夹子，少这两样就没法用。
 */
function bulkCollectionBody() {
  const selected = new Set(state.bulkCollectionIds);
  const rows = state.collections.map((collection) => `
    <button class="picker-row ${selected.has(collection.id) ? "is-selected" : ""}" data-action="bulk-collection-toggle" data-collection-id="${collection.id}">
      <span class="picker-check">${selected.has(collection.id) ? icon("check", 15) : ""}</span>
      <span class="picker-name">${escapeHtml(collection.name)}</span>
      <small>${collection.workCount} 篇</small>
    </button>`).join("");
  return `
    <div class="picker-list">${rows || '<p class="match-note">还没有收藏夹，在下面建一个。</p>'}</div>
    <div class="picker-new">
      <input id="bulk-picker-new-name" placeholder="新建收藏夹，输入名字后回车" autocomplete="off">
      <button class="quiet-button" data-action="bulk-collection-create">${icon("plus", 16)}新建</button>
    </div>`;
}

/** 只换勾选区，不重开弹窗（重开会丢滚动位置） */
function refreshBulkCollectionDom() {
  const holder = document.querySelector("#bulk-collection-body");
  if (!holder) return;
  holder.innerHTML = bulkCollectionBody();
  bindEvents();
}

/** 批量加收藏夹：勾选式弹窗，确定时按「并集」插入（不会把作品从别的夹子里踢出来） */
async function bulkCollectionPicker() {
  if (!state.selectedWorkIds.size) return;
  // 收藏夹列表平时只有进「我的收藏」页才拉；批量条在作者库上，先补齐免得弹窗里是空的
  if (!state.collections.length) await refreshCollections();
  state.bulkCollectionIds = [];
  showModal(modal("加入收藏夹",
    `<p class="match-note">把选中的 ${state.selectedWorkIds.size} 篇作品放进下面勾选的收藏夹。已经在里面的不会重复添加。</p><div id="bulk-collection-body">${bulkCollectionBody()}</div>`,
    `<span class="footer-spacer"></span><button class="quiet-button" data-action="close-modal">取消</button><button class="primary-button" data-action="bulk-collection-submit">确定</button>`));
}

async function submitBulkCollection() {
  const workIds = [...state.selectedWorkIds];
  const collectionIds = [...state.bulkCollectionIds];
  if (!collectionIds.length) { toast("先勾一个收藏夹", "error"); return; }
  try {
    await invoke("add_works_to_collections", { workIds, collectionIds });
    closeModal();
    state.bulkMode = false;
    state.selectedWorkIds.clear();
    state.bulkCollectionIds = [];
    await refreshCollections();
    await refreshWorks();
    render();
    toast(`已把 ${workIds.length} 篇作品加入 ${collectionIds.length} 个收藏夹`, "success");
  } catch (error) {
    toast(String(error), "error");
  }
}

/** 移出收藏夹的勾选区（和加入那边同构，只是没有任何「新建」入口） */
function bulkRemoveCollectionBody() {
  const selected = new Set(state.bulkRemoveCollectionIds);
  const rows = state.collections
    .map(
      (collection) => `
    <button class="picker-row ${selected.has(collection.id) ? "is-selected" : ""}" data-action="bulk-remove-toggle" data-collection-id="${collection.id}">
      <span class="picker-check">${selected.has(collection.id) ? icon("check", 15) : ""}</span>
      <span class="picker-name">${escapeHtml(collection.name)}</span>
      <small>${collection.workCount} 篇</small>
    </button>`,
    )
    .join("");
  return `<div class="picker-list">${rows || '<p class="match-note">还没有收藏夹。</p>'}</div>`;
}

function refreshBulkRemoveCollectionDom() {
  const holder = document.querySelector("#bulk-remove-body");
  if (!holder) return;
  holder.innerHTML = bulkRemoveCollectionBody();
  bindEvents();
}

/**
 * 批量移出收藏夹。和「加入」是两条独立的路 —— 加入是并集（只加不减），
 * 若把移出也做成「一次性替换」，用户勾一次就会把作品从别的夹子里踢出去。
 */
async function bulkRemoveCollectionPicker() {
  if (!state.selectedWorkIds.size) return;
  if (!state.collections.length) await refreshCollections();
  state.bulkRemoveCollectionIds = [];
  showModal(
    modal(
      "移出收藏夹",
      `<p class="match-note">把选中的 ${state.selectedWorkIds.size} 篇作品从下面勾选的收藏夹里移出去。作品本身不会删，只是不再属于这些夹子。</p><div id="bulk-remove-body">${bulkRemoveCollectionBody()}</div>`,
      `<span class="footer-spacer"></span><button class="quiet-button" data-action="close-modal">取消</button><button class="primary-button" data-action="bulk-remove-submit">确定</button>`,
    ),
  );
}

async function submitBulkRemoveCollection() {
  const workIds = [...state.selectedWorkIds];
  const collectionIds = [...state.bulkRemoveCollectionIds];
  if (!collectionIds.length) {
    toast("先勾一个收藏夹", "error");
    return;
  }
  try {
    const removed = await invoke("remove_works_from_collections", { workIds, collectionIds });
    closeModal();
    state.bulkMode = false;
    state.selectedWorkIds.clear();
    state.bulkRemoveCollectionIds = [];
    await refreshCollections();
    await refreshWorks();
    render();
    toast(removed ? `已移出 ${removed} 条收藏记录` : "这些作品本来就不在勾选的收藏夹里", removed ? "success" : "info");
  } catch (error) {
    toast(String(error), "error");
  }
}

/** 批量设评分：点星即提交（不用再点确定），底下一颗「清除评分」 */
function bulkRatingModal() {
  if (!state.selectedWorkIds.size) return;
  const stars = [1, 2, 3, 4, 5]
    .map(
      (value) =>
        `<button class="rating-choice" data-action="bulk-rating-submit" data-rating="${value}">${[1, 2, 3, 4, 5].map((index) => icon(index <= value ? "starFilled" : "star", 18)).join("")}<span>${value} 星</span></button>`,
    )
    .join("");
  showModal(
    modal(
      "批量设评分",
      `<p class="match-note">给选中的 ${state.selectedWorkIds.size} 篇作品统一打分，点哪一档就是哪一档。</p><div class="rating-choices">${stars}</div>`,
      `<span class="footer-spacer"></span><button class="quiet-button" data-action="bulk-rating-submit" data-rating="0">清除评分</button><button class="quiet-button" data-action="close-modal">取消</button>`,
    ),
  );
}

async function submitBulkRating(rating) {
  const workIds = [...state.selectedWorkIds];
  if (!workIds.length) return;
  const value = Number(rating) || 0;
  try {
    await invoke("set_works_rating", { workIds, rating: value });
    closeModal();
    state.bulkMode = false;
    state.selectedWorkIds.clear();
    await refreshWorks();
    render();
    toast(value ? `已把 ${workIds.length} 篇设为 ${value} 星` : `已清除 ${workIds.length} 篇的评分`, "success");
  } catch (error) {
    toast(String(error), "error");
  }
}

/**
 * 批量改标签：一个弹窗里同时给「追加」和「移除」两个框。
 * 只做追加 / 移除，**不做整体替换** —— 整体替换手滑一次就毁一批标签，风险太大。
 */
function bulkTagModal() {
  if (!state.selectedWorkIds.size) return;
  showModal(modal("批量改标签",
    `<div class="form-stack"><label>追加标签 <input id="bulk-tag-add" type="text" placeholder="多个标签用空格、逗号或竖线分隔" autocomplete="off"></label><label>移除标签 <input id="bulk-tag-remove" type="text" placeholder="留空表示不删任何标签" autocomplete="off"></label></div><p class="match-note">两个框可以只填一个。追加时已有的同名标签会跳过；移除只摘掉匹配上的标签，其他原样保留。作用于选中的 ${state.selectedWorkIds.size} 篇作品。</p>`,
    `<span class="footer-spacer"></span><button class="quiet-button" data-action="close-modal">取消</button><button class="primary-button" data-action="bulk-tag-submit">确定</button>`));
  window.requestAnimationFrame(() => document.querySelector("#bulk-tag-add")?.focus());
}

async function submitBulkTags() {
  const workIds = [...state.selectedWorkIds];
  const add = (document.querySelector("#bulk-tag-add")?.value || "").trim();
  const remove = (document.querySelector("#bulk-tag-remove")?.value || "").trim();
  if (!add && !remove) { toast("追加和移除至少填一个", "error"); return; }
  try {
    const changed = await invoke("update_works_tags", { workIds, add, remove });
    closeModal();
    state.bulkMode = false;
    state.selectedWorkIds.clear();
    await refreshWorks();
    render();
    toast(`已更新 ${changed} 篇作品的标签`, "success");
  } catch (error) {
    toast(String(error), "error");
  }
}

/**
 * 导出作品清单。`scope` = all / collection / ids。
 * 格式按用户选的扩展名判：.md / .markdown 走 Markdown，其余当 CSV（CSV 后端会写 UTF-8 BOM，Excel 打开不乱码）。
 */
async function runExport(scope, scopeId = null, workIds = null) {
  const label = scope === "collection" ? "收藏夹" : scope === "ids" ? "已选" : "全部作品";
  const path = await askSavePath({
    defaultPath: `作品清单-${label}.csv`,
    filters: [{ name: "CSV 表格", extensions: ["csv"] }, { name: "Markdown", extensions: ["md"] }],
  });
  if (!path) return;
  const lower = path.toLowerCase();
  const format = lower.endsWith(".md") || lower.endsWith(".markdown") ? "markdown" : "csv";
  try {
    const result = await invoke("export_work_list", { path, format, scope, scopeId, workIds });
    toast(`已导出 ${result.written} 篇作品`, "success");
  } catch (error) {
    toast(String(error), "error");
  }
}

/* ======================= 合集 EPUB（v1.2.9） ======================= */

// 合集导出的进度事件。浏览器预览里没有 Tauri 事件系统，订阅失败就退化成没有进度条。
async function listenAnthologyProgress(handler) {
  try {
    return await listen("anthology-export-progress", handler);
  } catch {
    return () => {};
  }
}

/**
 * 这批作品的系列序号范围（v1.3.68 用户规格）：连续写 `1-10`、断开写 `1-3,6-9`。
 *
 * 三道门槛，缺一不缀：①整批属于**同一个系列**（收藏夹合集横跨多个系列，缀上就是假系列）；
 * ②**每篇都排过号**（0 表示没排，混着没排号的缀出来是错数）；③序号列表非空。
 * 跟后端 `anthology_orders_range` 同一口径，改一处记得改另一处。
 */
function anthologyRangeLabel(works) {
  const list = works || [];
  if (!list.length) return "";
  const seriesIds = list.map((work) => String(work.seriesId || "").trim());
  if (seriesIds.some((id) => !id) || new Set(seriesIds).size !== 1) return "";
  const orders = list.map((work) => Number(work.seriesOrder) || 0);
  if (orders.some((order) => order <= 0)) return "";
  const sorted = [...new Set(orders)].sort((left, right) => left - right);
  const parts = [];
  let start = sorted[0];
  let prev = sorted[0];
  for (let index = 1; index <= sorted.length; index += 1) {
    const value = sorted[index];
    if (value === prev + 1) {
      prev = value;
      continue;
    }
    parts.push(start === prev ? `${start}` : `${start}-${prev}`);
    start = value;
    prev = value;
  }
  return parts.join(",");
}

/** 合集名带系列序号：`某某系列` → `某某系列(1-10)`；没排号就原样返回。 */
function anthologyTitle(title, works) {
  const range = anthologyRangeLabel(works);
  return range ? `${title}(${range})` : String(title);
}

/**
 * 把一个系列 / 一个收藏夹打成一整本 EPUB。
 *
 * `scopeKey` 形如 `<series|collection>:<id>` —— 作品 id 顺序**由前端定**：
 * 系列要按 `seriesOrder` 排、收藏夹要按收藏时间排，这两套口径前端手里现成，
 * 后端再排一次只会多一份要同步维护的排序规则。
 *
 * 正文和配图全部取自本地（正文 txt + 同名 `_images` 目录），不联网 ——
 * 想重新抓一遍正文用「重新下载 EPUB 版」，那是另一条路。
 */
async function exportAnthology(scopeKey, title) {
  const [kind, id] = String(scopeKey).split(":");
  let works = [];
  if (kind === "series") {
    // state.seriesItems 是后端原样给的整份（没被「只看最新」折过），顺序就是系列序号顺序
    works = state.seriesItems;
  } else if (kind === "collection") {
    works = state.collectionWorks;
  }
  const workIds = works.map((work) => work.id);
  if (!workIds.length) {
    toast("这批作品是空的，没什么可打包的", "info");
    return;
  }
  // 另存为的默认名也带系列序号（跟「合成为一本并阅读」落在作者目录里的那本同一个名字）
  const fullTitle = anthologyTitle(title, works);
  const path = await askSavePath({
    defaultPath: `${safeFileName(fullTitle)}.epub`,
    filters: [{ name: "EPUB 电子书", extensions: ["epub"] }],
  });
  if (!path) return;
  if (state.syncTask) {
    toast("有任务正在进行，等它结束再导出合集", "info");
    return;
  }
  state.syncTask = {
    kind: "anthology",
    label: "正在合成合集 EPUB",
    title: "正在准备…",
    current: 0,
    total: workIds.length,
    cancelAction: "hide-images-progress",
    cancelText: "隐藏进度",
  };
  render();
  const unlisten = await listenAnthologyProgress((event) => {
    const { total = 0, current = 0, title: label = "", done = false } = event.payload || {};
    if (done || !state.syncTask) return;
    state.syncTask.total = total;
    state.syncTask.current = current;
    state.syncTask.title = label;
    updateSyncFloater();
  });
  try {
    const result = await invoke("export_anthology_epub", { path, title: fullTitle, authorName: anthologyAuthor(works), workIds });
    unlisten();
    state.syncTask = null;
    render();
    const skipped = result.skipped?.length ? `，跳过 ${result.skipped.length} 篇（没有本地正文）` : "";
    const images = result.imageCount ? `，含配图 ${result.imageCount} 张` : "";
    toast(`已合成《${result.title}》：${result.chapters} 篇${images}，${formatMegabytes(result.sizeBytes)}${skipped}`, result.skipped?.length ? "info" : "success");
    if (result.skipped?.length) {
      const names = result.skipped.slice(0, 5).join("、");
      toast(`跳过的作品：${names}${result.skipped.length > 5 ? "…" : ""}`, "info");
    }
  } catch (error) {
    unlisten();
    state.syncTask = null;
    render();
    toast(String(error), "error");
  }
}

/**
 * 合集阅读（v1.3.68）：把系列 / 收藏夹的作品合成一本 EPUB，合完**直接打开**。
 *
 * 和 `exportAnthology` 的区别就一条：不弹「另存为」。产物固定在数据目录的
 * `anthologies/<合集名>.epub`，后端算一份素材指纹（作品名单 + 每篇正文文件的大小 /
 * 修改时间），指纹没变就直接开上次那本 —— 否则每点一次都要重打几十兆。
 *
 * `scopeKey` 形如 `<series|collection>:<id>`，顺序仍由前端定（系列按序号、收藏夹按收藏时间）。
 */
async function readAnthology(scopeKey, title) {
  const [kind] = String(scopeKey).split(":");
  const works = kind === "series" ? state.seriesItems : state.collectionWorks;
  const workIds = works.map((work) => work.id);
  if (!workIds.length) {
    toast("这批作品是空的，没什么可打包的", "info");
    return;
  }
  if (state.syncTask) {
    toast("有任务正在进行，等它结束再打开合集", "info");
    return;
  }
  state.syncTask = {
    kind: "anthology",
    label: "正在合成合集 EPUB",
    title: "正在准备…",
    current: 0,
    total: workIds.length,
    cancelAction: "hide-images-progress",
    cancelText: "隐藏进度",
  };
  render();
  const unlisten = await listenAnthologyProgress((event) => {
    const { total = 0, current = 0, title: label = "", done = false } = event.payload || {};
    if (done || !state.syncTask) return;
    state.syncTask.total = total;
    state.syncTask.current = current;
    state.syncTask.title = label;
    updateSyncFloater();
  });
  try {
    const result = await invoke("open_anthology_epub", {
      // 名字先在前端拼好（同系列 + 都排过号才缀「(1-10)」），前端提示与后端文件名才对得上
      title: anthologyTitle(title, works),
      authorName: anthologyAuthor(works),
      workIds,
    });
    unlisten();
    state.syncTask = null;
    render();
    const images = result.imageCount ? `，含配图 ${result.imageCount} 张` : "";
    const skipped = result.skipped?.length ? `，跳过 ${result.skipped.length} 篇（没有本地正文）` : "";
    if (result.cached) {
      toast(`《${result.title}》没变化，直接打开上次那本（${result.chapters} 篇${images}，${formatMegabytes(result.sizeBytes)}）`, "info");
    } else {
      toast(`已合成《${result.title}》：${result.chapters} 篇${images}，${formatMegabytes(result.sizeBytes)}${skipped}，正在打开`, result.skipped?.length ? "info" : "success");
    }
    if (result.skipped?.length) {
      const names = result.skipped.slice(0, 5).join("、");
      toast(`跳过的作品：${names}${result.skipped.length > 5 ? "…" : ""}`, "info");
    }
  } catch (error) {
    unlisten();
    state.syncTask = null;
    render();
    toast(String(error), "error");
  }
}

/** 合集作者名：同一个作者就写名字，混着两位以上写「多位作者」（一本电子书只能挂一个 creator） */
function anthologyAuthor(works) {
  const names = [...new Set(works.map((work) => String(work.authorName || "").trim()).filter(Boolean))];
  if (names.length === 1) return names[0];
  return names.length ? "多位作者" : "";
}

/** 名字里带不上路径分隔符，保存对话框会当成目录 */
function safeFileName(value) {
  const cleaned = String(value || "").replace(/[\\/:*?"<>|]/g, "_").trim();
  return cleaned || "合集";
}

/* ======================= 维护工具：补抓简介 / 文件体检（v1.2.0） ======================= */

/** 磁盘占用显示（到 GB 才换单位，几百 MB 时看 MB 更有感觉） */
function diskSize(bytes) {
  const value = Number(bytes) || 0;
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MB`;
  if (value >= 1024) return `${(value / 1024).toFixed(0)} KB`;
  return `${value} B`;
}

/**
 * 补抓简介：把同步时读到、但没落库的 Pixiv 简介补回来。
 *
 * 两段式：默认只抓「还没问过 Pixiv」的那些（问过、确认作者没写简介的会跳过，
 * 再问也是空的，纯白等 + 白喂风控）；等全库都问过一遍之后，再点这个按钮就会
 * 问一句要不要「重新检查一遍」（`recheck = true`，连确认过没简介的也再问一次）。
 */
/**
 * 补齐失效封面：作品在预览版/完整版之间搬家、或目录被整理过之后，
 * 库里的 cover_path 可能指向已经不存在的文件，卡片就显示「暂无封面」。
 * 后端按 Pixiv 作品 ID 重新取直链、下载到正文旁边并更正路径；正文也不在的跳过。
 */
async function backfillCovers() {
  confirmAction(
    "补齐失效封面",
    "逐个核对作品的封面文件是否还在，指向已经找不到的会按 Pixiv 作品 ID 重新下载到正文旁边。封面还在的不动，正文也找不到的跳过。",
    "开始补齐",
    async () => {
      let result;
      try {
        result = await invoke("backfill_work_covers", { authorId: null });
      } catch (error) {
        toast(String(error), "error");
        return;
      }
      const fixed = Number(result?.fixedCount || 0);
      const failed = Number(result?.failedCount || 0);
      const skipped = Number(result?.skippedCount || 0);
      if (!fixed && !failed && !skipped) {
        toast("所有作品的封面都在，不用补", "success");
        return;
      }
      const parts = [];
      if (fixed) parts.push(`补回 ${fixed} 张`);
      if (failed) parts.push(`${failed} 张没取到`);
      if (skipped) parts.push(`${skipped} 篇正文不在、没地方放`);
      toast(`封面补齐完成：${parts.join("，")}`, failed ? "info" : "success");
      await refreshVisibleList();
      render();
    }
  );
}

async function backfillSynopses(recheck = false) {
  if (!recheck) {
    let status = { pending: 0, checkedNoSynopsis: 0 };
    try { status = await invoke("synopsis_backfill_status"); } catch { /* 查询失败就当没得抓，下面按 0 处理 */ }
    const pending = Number(status?.pending) || 0;
    const checked = Number(status?.checkedNoSynopsis) || 0;
    if (pending === 0) {
      if (checked > 0) {
        confirmAction("重新检查作品简介", `剩下 ${checked} 篇没有简介的作品，之前都问过 Pixiv 了 —— 那边作者就是没写。要再全部检查一遍吗？会按设置里的抓取间隔一篇篇请求。`, "重新检查一遍", () => runSynopsisBackfill(true));
      } else {
        toast("所有作品都已经有简介了", "info");
      }
      return;
    }
    confirmAction("补抓作品简介", `还有 ${pending} 篇作品没有简介。只给「记录了 Pixiv 作品 ID、但还没问过」的作品各发一次请求，已经有简介的和上次确认过「作者没写简介」的都会跳过。篇数超过设置里那个抓取阈值时会自动拉开请求间隔（防触发 Pixiv 风控），右下角浮层会显示预计剩余时间；连接着失败说明可能已被限流，会自动加大间隔、实在不行就提前停下，不会白跑。随时可以终止。`, "开始补抓", () => runSynopsisBackfill(false));
    return;
  }
  runSynopsisBackfill(true);
}

/** 真正的补抓流程：挂浮层 → 听进度 → 收尾报数。`recheck` 见 `backfillSynopses`。 */
async function runSynopsisBackfill(recheck) {
  state.syncTask = { authorId: 0, cancelAuthorId: 0, label: "正在补抓简介", title: "", current: 0, total: 0, eta: 0, cancelling: false };
  render();
  let unlisten = () => {};
  try {
    unlisten = await listen("synopsis-backfill-progress", (event) => {
      const { total = 0, current = 0, title = "", etaSeconds = 0 } = event.payload || {};
      if (!state.syncTask) return;
      state.syncTask.total = total;
      state.syncTask.current = current;
      if (title) state.syncTask.title = title;
      state.syncTask.eta = etaSeconds;
      updateSyncFloater();
    });
  } catch { unlisten = () => {}; }
  try {
    const result = await invoke("backfill_synopses", { authorId: 0, recheck });
    unlisten();
    state.syncTask = null;
    await refreshAuthors();
    // 简介刚补回来，站着的那个列表也要跟着刷新（待补工作台 / 系列页同样在用简介）
    await refreshVisibleList();
    render();
    const noSynopsis = Number(result.noSynopsis) || 0;
    const more = noSynopsis ? `，另有 ${noSynopsis} 篇作者没写简介` : "";
    if (result.throttled) toast(`疑似被 Pixiv 限流，已提前停止：更新 ${result.updated} 篇${more}，失败 ${result.failed} 篇。建议过一会儿再试，或把设置里的抓取间隔调大。`, "error");
    else if (result.cancelled) toast(`已终止：更新 ${result.updated} 篇${more}，还有 ${result.total - result.updated - noSynopsis - result.failed} 篇没抓`, "info");
    else if (result.updated === 0 && noSynopsis > 0) toast(`补抓完成：这 ${noSynopsis} 篇在 Pixiv 上作者都没写简介，没有能补的内容${result.failed ? `；另有 ${result.failed} 篇请求失败` : ""}。`, "info");
    else toast(`补抓完成：更新 ${result.updated} 篇${more}${result.failed ? `，失败 ${result.failed} 篇` : ""}`, "success");
  } catch (error) {
    unlisten();
    state.syncTask = null;
    render();
    toast(String(error), "error");
  }
}

/**
 * 「补齐正文插图」。
 *
 * 配图功能是 v1.0.0 才进来的，在那之前下载的作品正文里还留着 Pixiv 的原始插图标记
 * （`[uploadedimage:…]` / `[pixivimage:…]`），磁盘上也没有 `{正文名}_images` 目录。
 *
 * v1.2.25 那版只是把图下到正文旁边、在正文里留一行 `[插图 N：…]` 指引 —— 纯文本里
 * 根本看不见图（用户 2026-10-04 报的「光补图没用」）。v1.2.26 改成：
 * **把带图作品转成带图阅读版（按设置里的 EPUB / HTML 格式）并绑定**，打开就是带图电子书；
 * v1.3.1 起阅读版一律**自包含**（EPUB 把图打进包、HTML 把图内嵌成 base64），
 * 生成后旁边那份 `{正文名}_images` 配图目录、以及作为中转的正文 txt 都会送进回收站 ——
 * 一篇作品最终只留一个文件。
 *
 * 判据全在后端，转过的作品不会再进来，再点一次就是「没有需要处理的」。
 */
async function backfillNovelImages() {
  let pending = 0;
  let orphans = 0;
  try {
    const status = await invoke("novel_image_backfill_status");
    pending = Number(status?.pending) || 0;
    orphans = Number(status?.orphans) || 0;
  } catch { /* 数不出来也照常往下问，后端那边还会再判一次 */ }
  if (!pending && !orphans) {
    toast("没有需要处理的正文插图", "info");
    return;
  }
  const parts = [];
  if (pending) parts.push(`${pending} 篇作品的正文里有插图、但还只绑着 txt`);
  if (orphans) parts.push(`${orphans} 篇阅读版作品旁边还留着多余的配图目录`);
  confirmAction(
    "补齐正文插图",
    `${parts.join("；")}。会把带图作品按设置里的阅读版格式（EPUB / HTML）重新生成并绑定 —— 图直接打进电子书里，打开就能看；生成后那份「正文名_images」配图目录和作为中转的正文 txt 会送进回收站（不是硬删，随时能捞回来），一篇作品只留一个文件。一篇接一篇请求、间隔跟设置里的抓取间隔一致（防触发 Pixiv 风控），右下角浮层显示进度，随时可以终止。`,
    "开始处理",
    () => runNovelImageBackfill(),
  );
}

/** 真正的补齐流程：挂浮层 → 听进度（复用批量下载阅读版的进度事件）→ 收尾报数。 */
async function runNovelImageBackfill() {
  // cancelAuthorId 传 0：和「整库补抓简介」一样，后端用 0 当整库键，终止按钮才真的能叫停
  state.syncTask = { authorId: 0, cancelAuthorId: 0, cancelText: "终止补齐", label: "正在补齐正文插图", title: "", current: 0, total: 0, cancelling: false };
  render();
  const unlisten = await listenReadingProgress((event) => {
    const { total = 0, current = 0, title = "", done = false } = event.payload || {};
    if (done || !state.syncTask) return;
    state.syncTask.total = total;
    state.syncTask.current = current;
    if (title) state.syncTask.title = title;
    updateSyncFloater();
  });
  let result;
  try {
    result = await invoke("backfill_novel_images");
  } catch (error) {
    unlisten();
    state.syncTask = null;
    render();
    toast(String(error), "error");
    return;
  }
  unlisten();
  state.syncTask = null;
  // 配图刚落地：作者卡上的「带图版」篇数、列表里的带图角标都要跟着变
  await refreshAuthors();
  await refreshAfterDetailChange();
  const failed = Number(result?.failed) || 0;
  const titles = result?.failedTitles || [];
  const names = titles.length ? `（${titles.slice(0, 3).join("、")}${titles.length > 3 ? "…" : ""}）` : "";
  const failedText = failed ? `，${failed} 篇失败${names}` : "";
  const updated = Number(result?.updated) || 0;
  const cleaned = Number(result?.cleaned) || 0;
  const images = Number(result?.imageCount) || 0;
  const cleanedText = cleaned ? `、清理配图目录 ${cleaned} 个` : "";
  if (result?.cancelled) toast(`已终止：转换 ${updated} 篇、配图 ${images} 张${cleanedText}${failedText}`, "info");
  else if (!updated && !cleaned) toast(`没有需要处理的正文插图${failedText}`, failed ? "info" : "success");
  else toast(`已转换 ${updated} 篇、配图 ${images} 张${cleanedText}${failedText}`, failed ? "info" : "success");
}

/** 文件体检：核对绑定的文件在不在，并统计磁盘占用 */
async function scanWorkFiles() {
  toast("正在核对文件…", "info");
  let report;
  try {
    report = await invoke("scan_work_files");
  } catch (error) {
    toast(String(error), "error");
    return;
  }
  const missing = report.missing || [];
  const authors = report.authors || [];
  const kindLabel = (kind) => (kind === "purchased" ? "完整版" : "预览版");
  const missingRows = missing.map((item) => `
    <div class="scan-row">
      <div class="scan-row-main"><strong>${escapeHtml(item.title)}</strong><span class="scan-kind">${kindLabel(item.kind)}</span></div>
      <div class="scan-path" title="${escapeHtml(item.path)}">${escapeHtml(item.path)}</div>
    </div>`).join("");
  const authorRows = authors.slice(0, 12).map((item) => `
    <div class="scan-row is-compact"><div class="scan-row-main"><strong>${escapeHtml(item.authorName)}</strong><span class="scan-count">${item.fileCount} 个文件</span></div><div class="scan-size">${diskSize(item.bytes)}</div></div>`).join("");
  const body = `
    <div class="scan-summary">
      <div class="scan-stat"><span>核对作品</span><strong>${report.checked}</strong></div>
      <div class="scan-stat ${missing.length ? "is-warn" : ""}"><span>文件丢失</span><strong>${missing.length}</strong></div>
      <div class="scan-stat"><span>占用文件</span><strong>${report.totalFiles}</strong></div>
      <div class="scan-stat"><span>占用空间</span><strong>${diskSize(report.totalBytes)}</strong></div>
    </div>
    <section class="detail-block">
      <h4>文件丢失${missing.length ? `（${missing.length}）` : ""}</h4>
      ${missing.length ? `<p class="match-note">这些作品数据库里还绑着文件，但硬盘上已经找不到了（可能被你自己挪走或删了）。软件不会去动硬盘上的任何东西，这里只处理数据库里的绑定。</p><div class="scan-list">${missingRows}</div>` : '<p class="match-note">绑定的文件都还在，没有发现失效的关联。</p>'}
    </section>
    <section class="detail-block">
      <h4>磁盘占用（按作者）</h4>
      ${authorRows ? `<div class="scan-list">${authorRows}</div>` : '<p class="match-note">还没有可统计的文件。</p>'}
    </section>`;
  const footer = `<span class="footer-spacer"></span><button class="quiet-button" data-action="close-modal">关闭</button>${missing.length ? `<button class="danger-button" data-action="clear-missing-bindings">清理这 ${missing.length} 条失效绑定</button>` : ""}`;
  showModal(modal("文件体检", body, footer, "is-wide"));
}

/** 清掉失效绑定。后端会重新扫一遍再清（不信任前端那份可能过期的清单），只改数据库、不碰硬盘。 */
async function clearMissingBindings() {
  try {
    const cleared = await invoke("clear_missing_bindings");
    closeModal();
    // 失效绑定一清，凡是列作品的地方都可能少几条 —— 交给统一那份去判断该刷哪边
    await refreshCollections();
    await refreshVisibleList();
    render();
    toast(`已清理 ${cleared} 条失效绑定，硬盘上的文件一律没动`, "success");
  } catch (error) {
    toast(String(error), "error");
  }
}

// 图文小说：打开同步时生成的阅读版（HTML 交给浏览器，EPUB 交给系统默认阅读器）
async function openWorkReading(workId) {
  try {
    await invoke("open_work_reading", { workId });
    closeModal();
  } catch (error) {
    toast(String(error), "error");
  }
}

// 订阅批量下载阅读版的进度事件。浏览器预览里没有 Tauri 事件系统，
// 订阅失败就退化成「没有进度条」，不影响主流程（跑完照常弹结果提示）。
async function listenReadingProgress(handler) {
  try {
    return await listen("reading-download-progress", handler);
  } catch {
    return () => {};
  }
}

// 「生成 HTML / EPUB / PDF 版」：抓最新正文 → 补配图（已有的跳过）→ 生成指定格式的
// 阅读版（与正文同目录同名）→ 把作品绑定到它。格式由按钮决定，不看设置
// （预览版 / 完整版属性不变，只是「打开作品」从此打开这份阅读版）。
// v1.3.6：右下角带进度浮层（抓取 → 配图 x/N → 生成），走 `reading-download-progress`。
async function downloadReadingVersion(workId, format) {
  const label = format === "epub" ? "EPUB" : format === "pdf" ? "PDF" : "HTML";
  // 右下角浮层是共用的，别把正在跑的同步任务（或另一篇的生成）顶掉
  if (state.syncTask && state.syncTask.kind !== "reading") {
    toast("同步任务正在进行，请等它结束或先终止", "info");
    return;
  }
  closeModal();
  state.syncTask = {
    kind: "reading",
    label: `正在生成 ${label} 版`,
    title: "正在准备…",
    current: 0,
    total: 3,
    cancelAction: "hide-images-progress",
    cancelText: "隐藏进度",
  };
  render();
  const unlisten = await listenReadingProgress((event) => {
    const { total = 0, current = 0, title = "", done = false } = event.payload || {};
    // 收尾那一条不做 UI 更新，浮层由 invoke 返回后统一收起
    if (done || !state.syncTask) return;
    state.syncTask.total = total;
    state.syncTask.current = current;
    state.syncTask.title = title;
    updateSyncFloater();
  });
  let result;
  try {
    result = await invoke("download_reading_version", { workId, format });
  } catch (error) {
    unlisten();
    state.syncTask = null;
    render();
    toast(String(error), "error");
    return;
  }
  unlisten();
  state.syncTask = null;
  render();
  // 统一走详情那套收尾：作品详情能从作者库 / 系列 / 所有作品 / 收藏夹 / 浏览历史 /
  // 待补工作台任一处打开，只挑一路刷新会让别的页面停在旧值
  // （用户报的「重新下载 EPUB 版并绑定后封面带图版图标不刷新」就是它）
  await refreshAfterDetailChange();
  const missing = result.missingCount ? `，${result.missingCount} 张配图没拿到` : "";
  const size = result.sizeBytes ? `：${formatMegabytes(result.sizeBytes)}` : "";
  const noImages = result.totalCount ? "" : "（这篇正文里没有配图）";
  toast(`已生成 ${label} 版并绑定${size}，含配图 ${result.savedCount} 张${missing}${noImages}`, missing ? "info" : "success");
}

function formatMegabytes(bytes) {
  const value = Number(bytes) || 0;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MB`;
  if (value >= 1024) return `${(value / 1024).toFixed(0)} KB`;
  return `${value} B`;
}

// EPUB 插图压缩的进度事件（v1.3.44）。和 reading-download-progress 一样，
// 浏览器预览里后端没有这条事件，listen 会抛，包一层给个空函数不打扰预览。
async function listenEpubCompressProgress(handler) {
  try {
    return await listen("epub-image-compress-progress", handler);
  } catch {
    return () => {};
  }
}

// 「字数重算」（v1.3.68，用户 2026-12-04）：缓存列 word_count 只在「绑定路径变了」
// 或「软件自己写了文件」时才作废；用户在资源管理器里把同名文件换一版，这两条都看不见，
// 卡片上就一直是旧数字。这里不看缓存，全库按盘上的文件重读一遍（秒级，手动点）。
async function recountAllWordCounts(trigger) {
  if (state.syncTask) {
    toast("有任务正在进行，请等它结束或先停止它", "info");
    return;
  }
  if (trigger) trigger.disabled = true;
  try {
    const result = await invoke("recount_all_word_counts");
    // 字数变了，卡片和「字数」筛选档都要跟着变
    await refreshVisibleList();
    render();
    const total = Number(result?.total || 0);
    const updated = Number(result?.updated || 0);
    const missing = Number(result?.missing || 0);
    const seconds = Math.max(1, Math.round(Number(result?.elapsedMs || 0) / 1000));
    const tail = missing ? `，${missing} 篇读不出正文（没绑文件，或绑的文件里没有可读文本）` : "";
    toast(`重算了 ${total} 篇：${updated} 篇算出字数${tail}，用时 ${seconds} 秒`, "success");
  } catch (error) {
    toast(`重算失败：${error}`, "error");
  } finally {
    if (trigger) trigger.disabled = false;
  }
}

// 「重算阅读版图片数」（v1.3.45 从「维护与数据」末尾的注入槽搬进「批量维护」）：
// 绑在 EPUB / HTML 上的作品，图片数可能早于绑定就存在，扫一遍把作品卡上的角标补对。
async function refreshReadingImageCounts(trigger) {
  if (trigger) trigger.disabled = true;
  try {
    const result = await invoke("refresh_reading_image_counts");
    const scanned = Number(result?.scannedCount || 0);
    const updated = Number(result?.updatedCount || 0);
    // 图片数变了，封面上的带图版角标也要跟着变 —— 一律刷「当前这个列表」
    await refreshVisibleList();
    render();
    toast(scanned ? `已重算 ${scanned} 篇阅读版的图片数（其中 ${updated} 篇有变化）` : "没有作品绑定在 EPUB / HTML 上", "success");
  } catch (error) {
    toast(String(error), "error");
  } finally {
    if (trigger) trigger.disabled = false;
  }
}

// 「重新识别带图标记」（v1.3.63）：老作品文件里有插图、带图标记却空着，逐篇看文件补上。
// 只往「有图」一个方向补 —— 所以必须先确认一次，免得把用户手动关掉的标记又勾回来。
async function rescanHasImages() {
  if (state.syncTask) {
    toast("有任务正在进行，请等它结束或先停止它", "info");
    return;
  }
  confirmAction("重新识别带图标记", "会把文件里确实有插图、但「带图版」没勾上的作品补成带图版。只往「有图」方向补，不会取消已有的标记；你以前手动关掉的也会被重新勾上。要继续吗？", "开始识别", async () => {
    try {
      const result = await invoke("rescan_has_images");
      const scanned = Number(result?.scannedCount || 0);
      const marked = Number(result?.markedCount || 0);
      await refreshVisibleList();
      render();
      toast(marked ? `看了一遍 ${scanned} 篇，补上带图标记 ${marked} 篇` : `看了一遍 ${scanned} 篇，没有需要补的`, "success");
    } catch (error) {
      toast(String(error), "error");
    }
  }, true);
}


// 档位与「生成 EPUB 时压」共用设置里那一档，所以这里不传参数；
// 同参数压过的书后端会直接跳过（记账表），反复点不会一次次劣化。
async function compressEpubImages(trigger) {
  if (state.syncTask) {
    toast("有任务正在进行，请等它结束或先停止它", "info");
    return;
  }
  const preset = state.settings?.epubImageQuality || "1200";
  if (preset === "off") {
    toast("现在这一档是「不压」：先在设置「下载与图文」里选一个画质再来", "info");
    return;
  }
  // v1.3.45：入口成了「批量维护」列表里的一行，跑的时候把那一行按住，防止连点
  if (trigger) trigger.disabled = true;
  state.syncTask = {
    kind: "epub-compress",
    label: "正在压缩 EPUB 插图",
    title: "正在准备…",
    current: 0,
    total: 0,
    unit: "",
    cancelAction: "cancel-epub-image-compress",
    cancelText: "停止压缩",
  };
  render();
  // v1.3.46：进度改成「一本转一圈、圈内按已压张数 / 这本总张数」。
  // 一本几百张图时事件会很密，重绘按 ~100ms 节流（最后一帧一定会补上）。
  let lastFlush = 0;
  let pendingFlush = 0;
  const flushFloater = () => {
    pendingFlush = 0;
    lastFlush = Date.now();
    updateSyncFloater();
  };
  const scheduleFloater = () => {
    if (pendingFlush) return;
    const wait = 100 - (Date.now() - lastFlush);
    if (wait <= 0) {
      flushFloater();
      return;
    }
    pendingFlush = window.setTimeout(flushFloater, wait);
  };
  const unlisten = await listenEpubCompressProgress((event) => {
    const payload = event.payload || {};
    const task = state.syncTask;
    if (payload.done || !task) return;
    const bookIndex = Number(payload.bookIndex || 0);
    const bookTotal = Number(payload.bookTotal || 0);
    if (bookIndex && bookTotal && !task.cancelling) {
      task.label = `正在压缩 EPUB 插图 · 第 ${bookIndex} / ${bookTotal} 本`;
    }
    task.current = Number(payload.current || 0);
    task.total = Number(payload.total || 0);
    task.unit = task.total ? "张" : "";
    if (payload.title) task.title = payload.title;
    scheduleFloater();
  });
  let result;
  try {
    result = await invoke("compress_epub_images");
  } catch (error) {
    unlisten();
    if (pendingFlush) window.clearTimeout(pendingFlush);
    state.syncTask = null;
    render();
    if (trigger) trigger.disabled = false;
    toast(String(error), "error");
    return;
  }
  unlisten();
  if (pendingFlush) window.clearTimeout(pendingFlush);
  state.syncTask = null;
  // 文件换了、体积也变了：当前列表的体积和封面都得跟着刷
  await refreshVisibleList();
  render();
  if (trigger) trigger.disabled = false;
  const scanned = Number(result?.scannedCount || 0);
  if (!scanned) {
    toast("没有找到绑定在作品上的 EPUB 文件", "info");
    return;
  }
  const compressed = Number(result?.compressedCount || 0);
  const skipped = Number(result?.skippedCount || 0);
  const failed = Number(result?.failedCount || 0);
  const saved = Number(result?.savedBytes || 0);
  const parts = [`完成 ${compressed} 本`];
  if (saved > 0) parts.push(`省了 ${formatMegabytes(saved)}`);
  if (skipped) parts.push(`跳过 ${skipped} 本`);
  if (failed) parts.push(`失败 ${failed} 本`);
  const head = result?.cancelled ? "已停止：" : "";
  toast(`${head}${parts.join(" / ")}`, failed ? "info" : "success");
}

// 批量：对勾选的作品「重新下载阅读版并绑定」，右下角带进度条。
// format 传空串＝跟随设置里选的格式（批量操作里的「补下配图（N）」走的就是这条），
// 传 "html" / "epub" 就是强制那种格式。
async function downloadSelectedReadings(format) {
  const workIds = [...state.selectedWorkIds];
  if (!workIds.length) { toast("请先进入批量操作，勾选要处理的作品", "info"); return; }
  // 右下角浮层是共用的，别把正在跑的同步任务的进度顶掉
  if (state.syncTask && state.syncTask.kind !== "reading") {
    toast("同步任务正在进行，请等它结束或先终止，再批量下载阅读版", "info");
    return;
  }
  const label = format === "epub" ? "EPUB" : format === "html" ? "HTML" : "阅读版";
  state.syncTask = {
    kind: "reading",
    label: `正在重新下载${label}并绑定`,
    title: "正在准备…",
    current: 0,
    total: workIds.length,
    cancelAction: "hide-images-progress",
    cancelText: "隐藏进度",
  };
  render();
  const unlisten = await listenReadingProgress((event) => {
    const { total = 0, current = 0, title = "", done = false } = event.payload || {};
    // 收尾那一条不做 UI 更新，浮层由 invoke 返回后统一收起
    if (done || !state.syncTask) return;
    state.syncTask.total = total;
    state.syncTask.current = current;
    state.syncTask.title = title;
    updateSyncFloater();
  });
  let result;
  try {
    result = await invoke("download_reading_versions", { workIds, format });
  } catch (error) {
    unlisten();
    state.syncTask = null;
    render();
    toast(String(error), "error");
    return;
  }
  unlisten();
  state.syncTask = null;
  state.bulkMode = false;
  state.selectedWorkIds.clear();
  // 批量下完同样要点亮封面上的带图版角标，走统一收尾才能覆盖所有列表页
  await refreshAfterDetailChange();
  // 这里是「一次换了一批作品的路径」，统一收尾只会补算当前打开的那一篇，再踢一次整批补算
  fillWordCountsInBackground(true);
  const failed = result.failedCount ? `，${result.failedCount} 篇失败` : "";
  const skipped = result.skippedCount ? `，跳过 ${result.skippedCount} 篇（已绑定）` : "";
  const names = result.failedTitles.length ? `（${result.failedTitles.slice(0, 3).join("、")}${result.failedTitles.length > 3 ? "…" : ""}）` : "";
  const formatName = String(result.format || "html").toUpperCase();
  if (!result.exportedCount) {
    toast(`没有需要重新下载的篇目${skipped}${failed}${failed ? names : ""}`, failed ? "info" : "success");
    return;
  }
  const size = result.totalBytes ? `，共 ${formatMegabytes(result.totalBytes)}` : "";
  toast(`已重新下载 ${formatName} 版并绑定 ${result.exportedCount} 篇${size}、配图 ${result.imageCount} 张${skipped}${failed}${failed ? names : ""}`, failed ? "info" : "success");
}

/** 文件名里认出来的作者名徽标（例如"作者：AAA"） */
function authorTagHtml(authorName) {
  if (!authorName) return "";
  return `<span class="file-author" title="文件名里写明了作者，因此只在「${escapeHtml(authorName)}」的作品里匹配">作者：${escapeHtml(authorName)}</span>`;
}

/** 命中到的角色名徽标 */
function characterTagsHtml(names) {
  if (!names || !names.length) return "";
  return names.map((name) => `<span class="char-tag">${escapeHtml(name)}</span>`).join("");
}

/** 文件名里写了作者、但作者不在作者库里的文件：按作者名分组，组下面是文件名，纯展示不给下拉框 */
/**
 * 「作者不在作者库里」那一块。
 *
 * `withCandidates`（v1.2.41）：走**自动匹配**那条路时，这些文件已经按全库列出了候选，
 * 用户要能自己勾（作者名可能只是别名没录进去），所以说明写成"去下面勾"；
 * 而扫单个作者目录那条路上它们确实只做展示，照旧。
 */
function unknownAuthorSection(groups, withCandidates = false) {
  if (!groups || !groups.length) return "";
  const rows = groups.map((group) => {
    const files = group.files.map((path) => {
      const fileName = path.split(/[\\/]/).pop();
      return `<li class="unknown-file" title="${escapeHtml(path)}">${escapeHtml(fileName)}</li>`;
    }).join("");
    return `<div class="unknown-group">
      <div class="unknown-author"><strong>${escapeHtml(group.author)}</strong><span class="unknown-count">${group.files.length} 个文件</span></div>
      <ul class="unknown-files">${files}</ul>
    </div>`;
  }).join("");
  return `<section class="unknown-section">
    <h3>作者不在作者库里</h3>
    <p class="read-only-note">${withCandidates
      ? `这些文件名里写明了作者（例如"作者：AAA"），但这位作者不在您的作者库里 —— 可能只是别名还没录进去。下面的列表里已经把它们按<strong>全库</strong>列了候选作品，请自己确认要归到哪一篇；这些文件一律<strong>不会自动搬</strong>。`
      : `这些文件名里写明了作者（例如"作者：AAA"），但这位作者不在您的作者库里，所以没有可以匹配的作品，这里只做展示。把这几位作者加进作者库后再来匹配，或者手工处理这些文件。`}</p>
    <div class="unknown-list">${rows}</div>
  </section>`;
}

function showManualGroupSelections(selections, unknownGroups = [], mode = "title", preselect = false) {
  const byCharacter = mode === "character";
  const rows = selections.map((selection, groupIndex) => {
    const recommendedCount = selection.candidates.filter((candidate) => candidate.recommended).length;
    const conflictCount = selection.candidates.filter((candidate) => candidate.conflict).length;
    const options = selection.candidates.map((candidate) => {
      // 只有「指定作者自动匹配」那条路（preselect=true）、且只有一个达标候选时才默认勾选；
      // 全库自动匹配一律不预勾 —— 相似度只是个参考，勾错一下文件就挪到别的作品里了。
      // v1.3.69：已经绑好完整版的**永不预勾**（勾了就是把原绑定换掉，必须用户亲手点）。
      const checked = preselect && recommendedCount === 1 && candidate.recommended && !candidate.hasFullBound ? "checked" : "";
      const conflictTag = candidate.conflict ? '<span class="group-conflict">已有同名文件</span>' : "";
      const boundTag = candidate.hasFullBound ? '<span class="group-bound" title="这篇已经有完整版了，勾选会把原来的绑定换掉">已有完整版</span>' : "";
      const charTags = characterTagsHtml(candidate.matchedCharacters);
      const score = byCharacter && charTags
        ? ""
        : `<span class="group-sim ${candidate.recommended ? "is-strong" : ""}">${candidate.similarity}%</span>`;
      return `<label class="group-option">
        <input type="checkbox" data-work-id="${candidate.workId}" ${checked}>
        <span class="group-option-text"><strong>${escapeHtml(candidate.authorName)}</strong><em>${escapeHtml(candidate.workTitle)}</em></span>
        ${charTags}${boundTag}${conflictTag}${score}
      </label>`;
    }).join("");
    const hint = byCharacter
      ? `<span class="group-file-hint is-strong">${selection.candidates.length} 个作品的角色名对得上，勾选几个就复制几份</span>`
      : recommendedCount > 1
        ? `<span class="group-file-hint is-strong">${recommendedCount} 个作品达到关联阈值，勾选几个就复制几份</span>`
        : `<span class="group-file-hint">${selection.candidates.length} 个候选作品</span>`;
    const conflictBar = conflictCount
      ? `<div class="group-conflict-bar">
           <span class="group-conflict-note">${conflictCount} 个候选在作者目录里已有同名文件，处理方式（默认覆盖原文件）：</span>
           <label><input type="radio" name="conflict-action-${groupIndex}" value="skip"><span>跳过</span></label>
           <label><input type="radio" name="conflict-action-${groupIndex}" value="overwrite" checked><span>覆盖原文件</span></label>
           <label><input type="radio" name="conflict-action-${groupIndex}" value="keepBoth"><span>保留两份</span></label>
         </div>`
      : "";
    return `<div class="group-item" data-group-file data-file-path="${escapeHtml(selection.filePath)}">
      <div class="group-file">${selection.subDir ? `<span class="group-subdir" title="文件所在子文件夹：${escapeHtml(selection.subDir)}">${escapeHtml(selection.subDir)}/</span>` : ""}${authorTagHtml(selection.authorName)}<span class="group-file-main"><span class="group-file-name" title="${escapeHtml(selection.fileName)}">${escapeHtml(selection.fileName)}</span>${characterTagsHtml(selection.matchedCharacters)}</span>${hint}</div>
      <div class="group-options">${options}</div>
      ${conflictBar}
    </div>`;
  }).join("");
  const empty = selections.length ? "" : `<p class="match-note">没有需要分组的文件。</p>`;

  showModal(modal("选择要分组到的作品", 
    `<p class="match-note">勾选 1 个作品＝移动文件；勾选多个作品＝复制多份，每个作品都会各自拿到一份，文件名按各自作品标题命名。${preselect ? "" : "这里默认不勾选任何作品，相似度达标也只做个标记，请自己确认。"}<br>${byCharacter ? "按角色匹配：只要角色名对得上就会列为候选（忽略标题相似度），所以请逐个确认。" : `<span class="group-tag">推荐</span> 表示该候选相似度已达到关联阈值；`}<span class="group-conflict">已有同名文件</span> 表示该作品的完整版目录里已存在同名文件；<span class="group-bound">已有完整版</span> 表示这篇已经绑过完整版文件，勾选会把它换掉，所以默认不勾；文件名前的灰色文字是它所在的子文件夹。</p>
     ${empty}<div class="match-list">${rows}</div>${unknownAuthorSection(unknownGroups, true)}`,
    `<button class="quiet-button" data-action="close-modal">稍后处理</button>
     <button class="primary-button" data-action="confirm-manual-group" ${selections.length ? "" : "disabled"}>确认分组</button>`
  , "is-wide"));
}

async function confirmManualGroup() {
  const choices = [...document.querySelectorAll("[data-group-file]")]
    .map((item) => ({
      filePath: item.dataset.filePath,
      workIds: [...item.querySelectorAll("input[type=checkbox]:checked")].map((box) => Number(box.dataset.workId)),
      conflictAction: item.querySelector('input[type="radio"]:checked')?.value || "overwrite",
    }))
    .filter((choice) => choice.workIds.length);
  
  if (choices.length === 0) {
    toast("没有勾选要分组的作品", "info");
    return;
  }
  
  try {
    const result = await invoke("confirm_manual_group", { choices });
    closeModal();
    await refreshAuthors();
    render();
    fillWordCountsInBackground(true); // 分组会移动/复制文件并重新绑定，字数要当场补上
    const dupNote = result.duplicatedCount ? `，其中 ${result.duplicatedCount} 个文件复制了多份` : "";
    const skipNote = result.skippedCount ? `，跳过 ${result.skippedCount} 个已存在同名文件的作品` : "";
    const failNote = result.failed?.length ? `，${result.failed.length} 个文件处理失败` : "";
    if (result.boundCount > 0) {
      toast(`已为 ${result.boundCount} 个作品绑定完整版文件${dupNote}${skipNote}${failNote}`, failNote ? "info" : "success");
    } else if (result.skippedCount > 0) {
      toast(`全部跳过：${result.skippedCount} 个作品已存在同名文件`, "info");
    } else {
      toast(`没有可绑定的作品${failNote}`, "error");
    }
    if (result.failed?.length) console.warn("分组失败的文件：", result.failed);
  } catch (error) {
    toast(`分组失败: ${error}`, "error");
  }
}

async function deleteAuthor(authorId) {
  confirmAction("确认删除作者", "删除作者只会移除软件记录和绑定关系，不会删除磁盘中的原始作品文件。", "删除作者", async () => {
    await invoke("delete_author", { authorId });
    state.activeAuthor = null; await refreshAuthors(); render();
    toast("作者记录已删除，原始文件未受影响", "success");
  });
}

async function exportBackup() {
  const path = await save({ defaultPath: "collection-library-backup.db", filters: [{ name: "数据库备份", extensions: ["db"] }] });
  if (!path) return;
  await invoke("export_backup", { path });
  toast("数据库备份已导出", "success");
}

async function restoreBackup() {
  const path = await open({ multiple: false, directory: false, filters: [{ name: "数据库备份", extensions: ["db"] }] });
  if (!path) return;
  confirmAction("确认恢复备份", "恢复会覆盖当前软件记录与绑定关系，但不会修改原始作品文件。", "恢复备份", async () => {
    await invoke("restore_backup", { path });
    state.activeAuthor = null; await refreshAuthors(); render();
    toast("已从备份恢复资料库", "success");
  });
}

/** 设置页「自动备份」那段列出来的备份文件（只展示最近 10 份，再多滚动也没意义） */
async function renderBackups() {
  const holder = document.querySelector("#backup-list");
  if (!holder) return;
  let entries = [];
  try {
    entries = await invoke("list_backups");
  } catch {
    entries = [];
  }
  state.backups = entries;
  if (!entries.length) {
    holder.innerHTML = '<p class="match-note">还没有自动备份。点下边的「立即备份一份」可以马上备一份。</p>';
    return;
  }
  holder.innerHTML = `<div class="backup-rows">${entries
    .slice(0, 10)
    .map(
      (entry) =>
        `<div class="backup-row"><span class="backup-time">${escapeHtml(entry.createdAt || "")}</span><span class="backup-size">${diskSize(entry.size)}</span><button class="quiet-button" data-action="restore-backup-file" data-path="${escapeHtml(entry.path)}">恢复这一份</button></div>`,
    )
    .join("")}</div>`;
  bindEvents();
}

/** 「立即备份一份」：走和后端自动备份同一条路（VACUUM INTO，拿到的是一致性快照） */
async function backupNow() {
  const button = document.querySelector('[data-action="backup-now"]');
  if (button) button.disabled = true;
  try {
    const entry = await invoke("backup_database_now");
    toast(`已备份一份（${humanSize(entry.size)}）`, "success");
    await renderBackups();
  } catch (error) {
    toast(String(error), "error");
  } finally {
    if (button) button.disabled = false;
  }
}

/** 从自动备份列表里直接恢复某一份 */
async function restoreBackupFile(path) {
  confirmAction("确认恢复备份", "恢复会用这一份备份覆盖当前数据库，当前记录会被替换掉。原始作品文件不受影响。", "恢复备份", async () => {
    await invoke("restore_backup", { path });
    state.activeAuthor = null;
    await refreshAuthors();
    render();
    toast("已从备份恢复资料库", "success");
  });
}

/**
 * 详情「生成 TXT 版」：从 Pixiv 重抓正文，在作品所在目录落一份 txt，
 * 并把作品绑到这份 txt 上（跟 HTML / EPUB / PDF 三个入口同一路子，作品原来在哪一侧就还留在哪一侧）。
 * v1.3.1 起旧的那份阅读版会进回收站 —— 一部作品只留一个绑定文件。
 * v1.3.6 起右下角带进度浮层；不再下载配图（图会被回收，下了白下）。
 */
async function redownloadNovelTxt(workId) {
  if (state.syncTask && state.syncTask.kind !== "reading") {
    toast("同步任务正在进行，请等它结束或先终止", "info");
    return;
  }
  closeModal();
  state.syncTask = {
    kind: "reading",
    label: "正在生成 TXT 版",
    title: "正在准备…",
    current: 0,
    total: 2,
    cancelAction: "hide-images-progress",
    cancelText: "隐藏进度",
  };
  render();
  const unlisten = await listenReadingProgress((event) => {
    const { total = 0, current = 0, title = "", done = false } = event.payload || {};
    if (done || !state.syncTask) return;
    state.syncTask.total = total;
    state.syncTask.current = current;
    state.syncTask.title = title;
    updateSyncFloater();
  });
  let path;
  try {
    path = await invoke("redownload_novel_txt", { workId });
  } catch (error) {
    unlisten();
    state.syncTask = null;
    render();
    toast(String(error), "error");
    return;
  }
  unlisten();
  state.syncTask = null;
  render();
  // 和 HTML / EPUB / PDF 那几条一样走统一收尾，别只照顾作者作品库那一页
  await refreshAfterDetailChange();
  toast(`已生成 TXT 版并绑定：${path}`, "success");
}

/**
 * 设置 →「清理多余预览版」：已有完整版的作品，预览版就没必要留了。
 * 分两步 —— 先只扫不删（apply=false）把数字报给用户，确认后才真动手。
 * 清理是「移进回收目录」而不是物理删除，所以敢让它一键跑；封面与配图会跟着搬到完整版目录。
 */
async function cleanupPreviewVersions() {
  try {
    const scan = await invoke("cleanup_redundant_previews", { apply: false });
    if (!scan.candidates) {
      toast("没有「同时挂着预览版和完整版」的作品，不用清理", "info");
      return;
    }
    const message = [
      `发现 ${scan.candidates} 篇作品同时挂着预览版与完整版。`,
      `其中 ${scan.ready} 篇的完整版文件确认在磁盘上，可以安全清掉预览版；另有 ${scan.skippedMissingFull} 篇完整版文件找不到，会跳过不动。`,
      "清出来的文件会送进 Windows 回收站（资源管理器里能还原），不是直接删除；封面和配图会跟着搬到完整版目录，避免断图和封面失效。",
    ].join("");
    confirmAction("清理多余预览版", message, "开始清理", async () => {
      const done = await invoke("cleanup_redundant_previews", { apply: true });
      state.activeAuthor = null;
      await refreshAuthors();
      render();
      const bits = [`清掉 ${done.cleaned} 篇预览版`];
      if (done.recordOnly) bits.push(`${done.recordOnly} 篇只剩库记录`);
      if (done.recycled) bits.push(`${done.recycled} 个文件/目录已送进回收站`);
      if (done.imagesMoved) bits.push(`搬走 ${done.imagesMoved} 个配图目录`);
      if (done.coversMoved) bits.push(`${done.coversMoved} 张封面跟着搬到完整版目录`);
      if (done.skippedMissingFull) bits.push(`跳过 ${done.skippedMissingFull} 篇（完整版文件找不到）`);
      if (done.recycleFailed) bits.push(`${done.recycleFailed} 个送回收站失败、原样留着`);
      toast(bits.join("，"), done.recycleFailed ? "info" : "success");
    }, true);
  } catch (error) {
    toast(String(error), "error");
  }
}

/**
 * 「新建作品」第一步（v1.2.92）：三种方式（粘贴文本 / Excel / 文件夹）都先出**预览新建结果**。
 *
 * 预览不是"统计一下有几条重复"，而是**一条一行、带勾选框**：没匹配到本地作品的默认勾上，
 * 匹配到的默认不勾、并在右边写明撞上了哪一篇（连相似度）。勾中的才会真的新建。
 */
/**
 * 文件名超长时的「中间省略」（v1.3.2）：保开头 + 保结尾（扩展名不会丢），中间用 … 收掉。
 *
 * 按**视觉宽度**估算（汉字 / 全角按 2、其余按 1）—— 纯按字符数会让中文名显得太满、
 * 拉丁长名被截太多。完整原文另有 `title` 悬停可看，所以截短只影响观感。
 */
function middleEllipsis(text, maxVisual = 74, headVisual = 52) {
  const value = String(text);
  const widthOf = (ch) => (ch.codePointAt(0) > 0x2e7f ? 2 : 1);
  let total = 0;
  for (const ch of value) total += widthOf(ch);
  if (total <= maxVisual) return value;
  const tailBudget = maxVisual - headVisual - 1; // -1 留给省略号
  let head = "";
  let used = 0;
  for (const ch of value) {
    const width = widthOf(ch);
    if (used + width > headVisual) break;
    head += ch;
    used += width;
  }
  let tail = "";
  used = 0;
  for (const ch of [...value].reverse()) {
    const width = widthOf(ch);
    if (used + width > tailBudget) break;
    tail = ch + tail;
    used += width;
  }
  return `${head}…${tail}`;
}

async function submitImport() {
  // 防重入（两道闸）：拉文件夹 + 跑相似度都要一会儿，连点两下会叠出两层「预览新建结果」，
  // 而 closeModal 一次只关最上层 ⇒ 越关越多。这里第二道闸兜住"上一次还没回来"。
  if (state.importBusy || document.querySelector(".import-rows")) return;
  state.importBusy = true;
  try {
    await runImportPreview();
  } finally {
    state.importBusy = false;
  }
}

/** 「新建作品」的归属（v1.3.12）：作者页 = 当前作者；**散篇页 = "散篇"占位作者**（id 0 哨兵，
 *  后端会取/建这个名字的散篇作者 —— 散篇库按 stray 作者分组，它会自然出现在列表里）。 */
function importTargetAuthor() {
  return state.activeAuthor || { id: 0, name: "散篇" };
}

/** 「新建作品」第一步的实际干活部分（拆出来只为让上面那道防重入闸能 try/finally 收干净）。 */
async function runImportPreview() {
  const pastePanel = document.querySelector('[data-panel="paste"]');
  const folderPanel = document.querySelector('[data-panel="folder"]');
  const singlePanel = document.querySelector('[data-panel="single"]');
  const usingPaste = !pastePanel.classList.contains("is-hidden");
  const usingFolder = !folderPanel.classList.contains("is-hidden");
  // v1.3.48：「文件」方式 —— 只收一个文件，后续链路与文件夹方式完全相同
  const usingSingle = !singlePanel.classList.contains("is-hidden");
  // 文件夹方式给的是**完整路径**（后端要拿它把文件绑成完整版）
  let lines = [];
  // 文件夹方式的目录：预览页顶部只显示一次（v1.2.99 用户要求 —— 每行都重复同一个
  // 目录没有信息量，还把那行挤得看不全文件名）
  let folderPath = "";
  // v1.3.48：「文件」方式选中的那一个文件（同样是完整路径）
  let singleFilePath = "";
  if (usingPaste) {
    const form = new FormData(document.querySelector("#paste-import-form"));
    const prefix = form.get("prefix").trim();
    lines = form.get("text").split(/\r?\n/).filter((line) => line.trim() && line.trim().startsWith(prefix));
  } else if (usingSingle) {
    // v1.3.48：只一个文件；白名单、大小门槛都交给后端，前端只负责把路径递过去
    const form = new FormData(document.querySelector("#single-import-form"));
    const path = form.get("singlePath");
    if (!path) throw new Error("请先选择一个作品文件");
    singleFilePath = String(path);
    const settings = await invoke("get_app_settings");
    const minimumSizeBytes = Number(settings.minimumTextCount || 0);
    lines = await invoke("read_import_single_file", { path: singleFilePath, minimumSizeBytes });
  } else if (usingFolder) {
    const form = new FormData(document.querySelector("#folder-import-form"));
    const path = form.get("folderPath");
    if (!path) throw new Error("请先选择作品文件夹");
    folderPath = String(path);
    const settings = await invoke("get_app_settings");
    const minimumSizeBytes = Number(settings.minimumTextCount || 0);
    lines = await invoke("read_import_folder", { path, minimumSizeBytes });
  } else {
    const form = new FormData(document.querySelector("#file-import-form"));
    const path = form.get("filePath");
    if (!path) throw new Error("请先选择 Excel 或 CSV 文件");
    lines = await invoke("read_import_file", { path, column: Number(form.get("column") || 1) });
  }
  const preview = await invoke("preview_import_bytes", { authorId: importTargetAuthor().id, lines });
  const candidates = preview.candidates || [];
  if (!candidates.length && !(preview.invalidLines || []).length) {
    toast("这个来源里没找到任何作品名", "info");
    return;
  }
  // 被跳过的行也列出来（v1.2.81）：光说"跳过 1 条"用户只能猜是哪条、为什么
  const invalidBlock = (preview.invalidLines || []).length
    ? `<p class="import-note">下面这些行<strong>没被认出来</strong>，所以跳过了 —— 每行要写成「<strong>日期 + 标题</strong>」，日期可以省略；只写日期或只写符号的行不算一条：</p><div class="duplicate-list">${preview.invalidLines.map((item) => `<span>${escapeHtml(item)}</span>`).join("")}</div>`
    : "";
  const matchedCount = candidates.filter((item) => item.matchedWorkId).length;
  const rows = candidates.map((item, index) => {
    // v1.3.3：达到**最小相似度**的匹配全部摆出来、一律默认不勾（要建自己勾）。
    // 「撞上」＝达到关联相似度（橙色）；「相近」＝只过最小相似度（浅色，建之前建议核对）。
    const checked = item.matchedWorkId ? "" : " checked";
    const badge = item.matchedWorkId
      ? (item.matchedStrong
        ? `<span class="import-match" title="本地已有这篇作品">撞上：${escapeHtml(item.matchedTitle)}（${item.matchedScore}%）</span>`
        : `<span class="import-near" title="本地有相似的作品，建之前建议核对">相近：${escapeHtml(item.matchedTitle)}（${item.matchedScore}%）</span>`)
      : `<span class="import-faint">本地没有相近的作品</span>`;
    // 文件夹方式直接显示**文件名原文**（v1.2.99 用户要求）—— 带后缀，一眼看出哪篇是 txt、哪篇是 epub；
    // 路径不在这儿重复了，顶部统一显示一次。粘贴 / Excel 没有源文件，只能显示解析出来的标题。
    const label = item.sourcePath
      ? String(item.sourcePath).split(/[\\/]/).pop()
      : (item.releaseDate ? `${item.releaseDate} ${item.title}` : item.title);
    // v1.3.2：长文件名**中间省略**（开头 + … + 结尾，扩展名不会丢）；完整原文放 title 悬停看
    const shown = middleEllipsis(label);
    return `<label class="import-row" data-index="${index}"><input type="checkbox" data-import-pick${checked}><span class="import-row-main"><strong title="${escapeHtml(label)}">${escapeHtml(shown)}</strong></span>${badge}</label>`;
  }).join("");
  const folderLine = folderPath
    ? `<p class="import-folder">${icon("folder", 15)}<span>${escapeHtml(folderPath)}</span></p>`
    : singleFilePath
      ? `<p class="import-folder">${icon("upload", 15)}<span>${escapeHtml(singleFilePath)}</span></p>`
      : "";
  const bindNote = usingFolder
    ? "（文件夹方式还会把对应文件绑成完整版、搬进完整版目录）"
    : usingSingle
      ? "（会把选中的那个文件绑成完整版、搬进完整版目录）"
      : "";
  const body = `${folderLine}<p class="import-summary">共 <strong>${candidates.length}</strong> 条：其中 <strong>${matchedCount}</strong> 条和本地已有作品相近（达到最小相似度），已经自动取消勾选。勾上的才会新建${bindNote}。</p><div class="import-rows">${rows}</div>${invalidBlock}`;
  closeModal();
  // v1.3.2：弹窗加宽到 960 档（和「选择要关联的作品」「选择要分组到的作品」一致）——文件名一长这里太挤
  showModal(modal("预览新建结果", body, `<button class="quiet-button" data-action="close-modal">取消</button><span class="footer-spacer"></span><button class="quiet-button" data-action="import-toggle-all" data-checked="true">全选</button><button class="quiet-button" data-action="import-toggle-all" data-checked="false">全不选</button><button class="primary-button" data-action="import-confirm">确认新建</button>`, "is-wide"));
  // 「确认新建」的说明里要报数，选一个就更新一次
  const confirmButton = document.querySelector('[data-action="import-confirm"]');
  const syncCount = () => {
    const picked = document.querySelectorAll("[data-import-pick]:checked").length;
    if (confirmButton) {
      confirmButton.textContent = picked ? `确认新建（${picked} 条）` : "确认新建";
      confirmButton.disabled = !picked;
    }
  };
  document.querySelectorAll(".import-rows").forEach((list) => list.addEventListener("change", syncCount));
  syncCount();
  // 这一步只把"用户勾了什么"记下来，真正落库在 confirmImportPreview()（要再确认一次）
  state.pendingImport = { candidates, usingFolder };
}

/** 预览里点「确认新建」：再来一道确认框 —— 确认框只有取消和确认，没有"跳过/覆盖"那些开关。 */
function confirmImportPreview() {
  const pending = state.pendingImport;
  if (!pending) return;
  const picked = [];
  document.querySelectorAll(".import-row").forEach((row) => {
    const box = row.querySelector("[data-import-pick]");
    if (!box || !box.checked) return;
    const item = pending.candidates[Number(row.dataset.index)];
    if (item) picked.push(item);
  });
  if (!picked.length) {
    toast("一条都没勾 —— 至少勾一条再确认新建", "info");
    return;
  }
  const folderPicked = picked.filter((item) => item.sourcePath).length;
  const lines = [
    `将在「${importTargetAuthor().name}」名下新建 ${picked.length} 篇作品。`,
    folderPicked ? `其中 ${folderPicked} 篇会把对应文件绑成完整版，并把文件搬进这位作者的完整版目录。` : "",
    "新建之后不能一键撤销，请确认勾选的是你要的那些。",
  ].filter(Boolean).join("");
  confirmAction("确认新建", lines, "确认新建", async () => {
    const selections = picked.map((item) => ({
      title: item.title,
      releaseDate: item.releaseDate || "",
      sourcePath: item.sourcePath || "",
    }));
    const result = await invoke("commit_import", { authorId: importTargetAuthor().id, selections });
    state.pendingImport = null;
    await refreshWorks();
    await refreshAuthors();
    // v1.3.12：散篇页也能发起「新建作品」（导入到"散篇"名下）—— 把散篇列表也刷上
    if (state.homeView === "stray") await refreshStrayWorks();
    render();
    // v1.2.99：新建的作品字数是 -1（未算）。这里不补算的话要等**下次重启软件**
    // 才会被后台补上 —— 刚导入的 epub 就会一直显示不出字数（用户 2026-10-14 报的）。
    // 传 true：算完当场把字数补到卡片上，不用刷新。
    if (result.created > 0) fillWordCountsInBackground(true);
    const bits = [`新建 ${result.created} 篇`];
    if (result.matched) bits.push(`${result.matched} 篇撞上已有作品、没建`);
    if (result.failed) bits.push(`${result.failed} 篇的文件没能绑成完整版`);
    toast(bits.join("，"), result.failed ? "info" : "success");
  });
}

function isPixivNovelUrl(value) {
  try {
    const url = new URL(value.trim());
    return url.protocol === "https:" && url.hostname === "www.pixiv.net" && url.pathname === "/novel/show.php" && /^\d+$/.test(url.searchParams.get("id") || "");
  } catch {
    return false;
  }
}

function pixivSyncModal() {
  const author = state.activeAuthor;
  // 融合出来的作者自己没有目录：落点按组内各账号自己的目录走，所以有账号就算目录齐了。
  const hasDirs = Boolean((author.previewDir && author.purchasedDir) || author.accounts > 0);
  showModal(modal("作品同步", `
    <form id="pixiv-sync-form" class="form-stack">
      <div class="sync-intro"><span class="sync-intro-icon">${icon("sync", 22)}</span><div><strong>同步 Pixiv 小说</strong><p>${!hasDirs ? (!author.previewDir ? "请先在作者设置中绑定预览版文件夹。" : "请先在作者设置中绑定完整版文件夹。") : author.accounts > 0 ? "按组内各个账号分别同步，作品统一归到这位作者名下。" : !author.homepage ? "填写单篇小说地址可直接同步；批量同步则需先填写作者主页。" : "将下载新小说正文、封面与标签到预览版目录。"}</p></div></div>
      <label>单篇小说地址 <input name="novelUrl" type="url" placeholder="https://www.pixiv.net/novel/show.php?id=28686066"><small>填写有效地址后只同步该作品，不更新上次成功同步时间，也不使用日期范围。</small></label>
      <div class="date-range"><label>开始日期 <input name="startDate" type="date"></label><label>结束日期 <input name="endDate" type="date"></label></div>
      <small>批量同步时，投稿时间以 Pixiv 原始投稿时间为准。不填日期时，会核对作者主页上的全部作品，已收藏的自动跳过；填写日期后，只检查投稿时间落在该范围内的作品。已有作品会先按 Pixiv 小说 ID、再按关联相似度跳过。</small>
      <p class="read-only-note">点击开始后同步会在后台进行，窗口关闭也不影响；进度显示在页面右下角，可随时终止。</p>
    </form>`, `<button class="quiet-button" data-action="close-modal">取消</button><button class="primary-button" data-action="confirm-pixiv-sync" ${hasDirs && (author.homepage || author.accounts > 0) ? "" : "disabled"}>${icon("sync", 17)}开始同步</button>`));
  const novelUrlInput = document.querySelector('[name="novelUrl"]');
  const syncButton = document.querySelector('[data-action="confirm-pixiv-sync"]');
  novelUrlInput?.addEventListener("input", () => {
    const canSync = Boolean(hasDirs && (author.homepage || author.accounts > 0 || isPixivNovelUrl(novelUrlInput.value)));
    syncButton.disabled = !canSync;
  });
}

// 同步前探一次作者主页：后端只发一次 `/ajax/user/{uid}`，404 就是「该用户已退会」。
//
// **探测本身失败不算错误** —— 连不上只代表「不知道」，照常往下同步：不能因为一次
// 网络抖动就把整轮同步打断，更不能顺手把作者判成销号。判据为什么是 404、为什么
// 不能复用同步的第一跳，见后端 `PixivAuthorStatus` 的注释。
async function probeAuthorStatus(authorId) {
  try {
    const result = await invoke("check_pixiv_author", { authorId });
    // 只有拿到明确状态才算数：后端没回、或回了空对象，都按「不知道」处理，
    // 让同步照常往下走 —— 宁可多跑一次同步，也不能凭空把作者判成销号。
    return result && result.status ? result : { status: "unreachable", message: "" };
  } catch (error) {
    return { status: "unreachable", message: String(error) };
  }
}

/**
 * 同步前的 Cookie 体检（用户 2026-10-15 要求）：没填就在开跑之前提示，别让人白等一趟。
 *
 * **不拦死** —— 匿名也能拉到公开作品，所以留一个「仍然同步」的口子；
 * 选了「去设置里填」就返回 false，调用方直接收工。
 */
async function ensurePixivCookie() {
  if (String(state.settings?.pixivCookie || "").trim()) return true;
  return await new Promise((resolve) => {
    showModal(modal("还没填 Pixiv Cookie",
      `<div class="cookie-warning">
        <p>这一趟同步没拿到 Pixiv Cookie。填与不填的差别：</p>
        <ul>
          <li>不填：只能拉到公开作品，敏感（R-18）作品、完整作品列表都拿不到</li>
          <li>填了：正常同步，和 Pixiv 上看到的对得上</li>
        </ul>
        <p>在设置里粘一次就行，旁边还有「测试 Cookie」可以先验一下有没有生效。</p>
      </div>`,
      `<button class="quiet-button" data-action="cookie-need-skip">仍然同步</button>
       <button class="primary-button" data-action="cookie-need-settings">去设置里填</button>`));
    document.querySelector('[data-action="cookie-need-skip"]')?.addEventListener("click", () => {
      closeModal();
      resolve(true);
    });
    document.querySelector('[data-action="cookie-need-settings"]')?.addEventListener("click", async () => {
      closeModal();
      // 单作者那条路的同步弹窗可能还在下面一层，一起收掉，免得叠成三层
      closeModal();
      await settingsModal();
      resolve(false);
    });
  });
}

async function syncPixivWorks() {
  const form = document.querySelector("#pixiv-sync-form");
  if (!form) return;
  const { startDate = "", endDate = "", novelUrl = "" } = Object.fromEntries(new FormData(form).entries());
  const authorId = state.activeAuthor.id;
  const authorName = state.activeAuthor.name;
  // 同步前的 Cookie 体检（放在 closeModal 之前：提示得叠在同步弹窗上面，
  // 用户才看得出是「这一趟」缺东西）
  if (!(await ensurePixivCookie())) return;
  // 填了单篇链接时不必（也没法）查作者主页 —— 这一趟同步的就是那一篇
  const probeAuthor = !isPixivNovelUrl(novelUrl);
  // 同步放后台跑：先关掉弹窗，主界面右下角显示进度，用户可以继续浏览其他内容
  closeModal();
  // phase 先停在 "checking"：这一步会真的连一次作者主页（`check_pixiv_author`），
  // 判到退会就直接收尾、连同步都不发起。过了这一步才切到 downloading。
  state.syncTask = { authorId, label: `正在同步 ${authorName}`, title: "", phase: probeAuthor ? "checking" : "downloading", current: 0, total: 0, cancelling: false };
  render();
  if (probeAuthor) {
    const probe = await probeAuthorStatus(authorId);
    // 探测期间用户点了「终止同步」：任务已被清掉，安静退出
    if (!state.syncTask) return;
    if (probe.status === "retired") {
      state.syncTask = null;
      await refreshAuthors();
      state.activeAuthor = state.authors.find((author) => author.id === authorId) || state.activeAuthor;
      render();
      toast(`「${authorName}」的主页在 Pixiv 上已经打不开了（多半已销号或封号），已跳过同步，卡片已标灰。`, "error");
      return;
    }
    state.syncTask.phase = "downloading";
    updateSyncFloater();
  }
  const unlisten = await listen("pixiv-sync-progress", (event) => {
    const { total = 0, current = 0, title = "" } = event.payload || {};
    if (!state.syncTask) return;
    state.syncTask.phase = "downloading";
    state.syncTask.total = total;
    state.syncTask.current = current;
    state.syncTask.title = title;
    updateSyncFloater();
  });
  let result;
  try {
    result = await invoke("sync_pixiv_novels", { authorId, startDate, endDate, novelUrl });
  } catch (error) {
    unlisten();
    state.syncTask = null;
    render();
    toast(`同步失败：${error}`, "error");
    return;
  }
  unlisten();
  state.syncTask = null;
  await refreshAuthors();
  state.activeAuthor = state.authors.find((author) => author.id === authorId) || state.activeAuthor;
  await refreshWorks();
  render();
  // 销号在发起同步之前就判掉了（见上面的 `check_pixiv_author`），这里不必再收尾判断。
  // 刚同步进来的作品字数还是 -1（路径一变触发器就标回未算），重新踢一次后台补算，
  // 否则要等下次开软件卡片上才有字数。算完它会自己刷新列表。
  fillWordCountsInBackground(true);
  // 这次同步如果发现作者在 Pixiv 上已经没有作品了（后端会把他标成「已销号或封号」），
  // 就别再报「已下载 0 篇」了 —— 直接说清是怎么回事（v1.2.62 用户反馈）
  if (state.missingAuthorIds.has(authorId) && !result.downloadedCount) {
    toast("这位作者在 Pixiv 上已经没有作品了（多半已销号或封号）；本地已收的作品和文件都还在，不受影响。", "error");
    return;
  }
  const summaryParts = [
    `已下载 ${result.downloadedCount} 篇`,
    `已关联 ${result.reusedPreviewCount || 0} 篇已有预览版`,
    `已跳过 ${result.skippedExistingCount} 篇已有作品`,
  ];
  // 这两项只在**真有作品被筛掉**时才报。默认情况下它们恒为 0，
  // 每次都在收尾里列一遍，只会让人以为「我没选日期，怎么日期筛除了」。
  if (result.skippedDateCount) summaryParts.push(`投稿时间在日期范围外 ${result.skippedDateCount} 篇`);
  if (result.skippedSizeCount) summaryParts.push(`小于设定体积 ${result.skippedSizeCount} 篇`);
  const summary = summaryParts.join("；");
  if (result.throttled) {
    toast(`疑似被 Pixiv 限流，已提前停止；${summary}${result.failedCount ? `；${result.failedCount} 篇失败` : ""}。建议过一会儿再试，或把设置里的抓取间隔调大。`, "error");
  } else if (result.cancelled) {
    toast(`同步已终止；${summary}`, "info");
  } else if (result.failedCount) {
    const why = failureReasonText(result.failedReasons, result.failedCount);
    toast(`${summary}；${result.failedCount} 篇失败，将在下次同步时重试${why ? `（${why}）` : ""}`, "info");
  } else {
    toast(summary, "success");
  }
}

// 作者库的「同步所有作者」：两段式（v1.3.15），全程后台运行，右下角为每位作者各显示一根进度条。
//   第一段「盘点」：4 个并发位并行滚动 —— 每位作者 探测主页 → 抓作品列表 → 核对出新作品清单；
//   第二段「抓取」：把所有人新作品数汇总成总数，一次性定节奏（超过设置阈值 ⇒ 逐篇间隔；
//   没超过 ⇒ 6 路并发），再按作者顺序逐位抓详情、落盘（复用既有单作者同步的整套流水线）。
// 列表只抓一次：盘点段核对好的清单直接传给第二段，不会重扫。
async function syncAllAuthors(targetsOverride) {
  if (state.syncTask) { toast("已有同步任务正在进行，请等待完成或先终止", "info"); return; }
  // 同步前的 Cookie 体检（用户 2026-10-15 要求，见 ensurePixivCookie）
  if (!(await ensurePixivCookie())) return;
  // 「散篇」作者不参与整库同步（用户要求）：它们只是下载时的落脚点，
  // 菜单里连卡都不显示，更不该去拉它们主页上的全部作品。
  // targetsOverride：设置里开了「新建作者 / 散篇转正时同步其所有作品」时，只同步刚建档 / 转正的那几位。
  // 融合作者（v1.3.61）：自己那一行没有主页，主页在成员账号上 —— 有账号就算可同步，
  // 后端会按账号逐个拉；成员行本身跳过（它们已经被并进去了，再单独跑一遍是白跑）。
  const targets = targetsOverride || state.authors.filter((author) => !author.stray && !author.mergedInto && ((author.previewDir && author.purchasedDir) || author.accounts > 0) && (author.homepage || author.accounts > 0));
  if (!targets.length) {
    toast("没有可同步的作者：请先填写作者主页，并绑定预览版与完整版文件夹", "info");
    return;
  }
  state.syncTask = {
    authorId: null,
    phase: "scan",
    label: `正在盘点 ${targets.length} 位作者的作品列表`,
    cancelling: false,
    scanTotal: targets.length,
    scanDone: 0,
    fetchTotal: 0,
    fetchDone: 0,
    activeItems: [],
    authors: targets.map((author) => ({ authorId: author.id, name: author.name, status: "pending", current: 0, total: 0, title: "", note: "" })),
  };
  render();
  const task = state.syncTask;
  // 浏览器预览没有 Tauri 事件通道（listen 会直接抛错）。挂不上就继续跑：
  // 并发分支本来就不依赖事件，串行分支只是少了逐篇进度，不影响结果。
  let unlisten = () => {};
  try {
    unlisten = await listen("pixiv-sync-progress", (event) => {
      // 抓取阶段的串行分支才用后端逐篇进度；并发分支按「一篇一个任务」计数，
      // 每篇结束时前端自己 +1，不会被多路事件互相覆盖。
      if (!state.syncTask || state.syncTask.phase !== "fetch" || state.syncTask.fetchMode !== "serial") return;
      const { current = 0 } = event.payload || {};
      const base = state.syncTask.fetchBase || 0;
      const total = state.syncTask.fetchTotal || 0;
      state.syncTask.fetchDone = Math.min(base + Math.max(0, Number(current) || 0), total);
      updateSyncFloater();
    });
  } catch (error) {
    console.log("预览里没有同步事件通道，按无事件模式继续:", error);
  }

  let stopped = false;
  let doneAuthors = 0;
  let downloaded = 0;
  let anyAdded = false;
  let throttledHit = false;
  const scanResults = [];
  const failures = [];
  const missingAuthors = [];
  const failedAuthors = new Map();
  const addFailure = (text) => {
    if (text && !failures.includes(text)) failures.push(text);
  };
  const authorDownloads = new Map();
  const resultDownloadedForAuthor = (authorId) => authorDownloads.get(authorId) || 0;
  const noteAuthorFailure = (author, count = 1, reason = "") => {
    const item = failedAuthors.get(author.id) || { name: author.name, count: 0, reasons: new Set() };
    item.count += count;
    if (reason) item.reasons.add(reason);
    failedAuthors.set(author.id, item);
  };

  // ── 第一段：并发盘点（4 个并发位逐位滚动，进度按作者数）────────────────
  const SCAN_CONCURRENCY = 4;
  let scanCursor = 0;
  const scanWorker = async () => {
    for (;;) {
      if (!state.syncTask || state.syncTask.cancelling) { stopped = true; return; }
      const index = scanCursor++;
      if (index >= targets.length) return;
      const author = targets[index];
      const row = state.syncTask.authors.find((item) => item.authorId === author.id);
      if (row) { row.status = "checking"; row.note = ""; row.title = ""; row.current = 0; row.total = 0; }
      syncActiveAdd(state.syncTask, author.id, author.name);
      updateSyncFloater();
      const probe = await probeAuthorStatus(author.id);
      if (!state.syncTask || state.syncTask.cancelling) {
        syncActiveRemove(state.syncTask, author.id);
        stopped = true;
        return;
      }
      if (probe.status === "retired") {
        if (row) { row.status = "missing"; row.note = "主页打不开（可能已销号或封号），已跳过同步"; }
        missingAuthors.push(author.name);
      } else {
        try {
          const result = await invoke("sync_pixiv_novels", { authorId: author.id, startDate: "", endDate: "", novelUrl: "", scanOnly: true });
          const candidates = (result && result.candidates) || [];
          // 盘点接口本来就带回了标题，留着给抓取阶段的浮层显示「正在抓取：<作品名>」
          const candidateTitles = (result && result.candidateTitles) || [];
          scanResults.push({ author, candidates, titles: new Map(candidateTitles.map((item) => [String(item.id), item.title || ""])) });
          if (row) {
            row.status = "scanned";
            row.total = candidates.length;
            row.note = candidates.length ? `待抓取 ${candidates.length} 篇` : "已是最新，无新作品";
          }
        } catch (error) {
          noteAuthorFailure(author, 1, String(error));
          if (row) { row.status = "failed"; row.note = String(error); }
        }
      }
      syncActiveRemove(state.syncTask, author.id);
      state.syncTask.scanDone = Math.min((state.syncTask.scanDone || 0) + 1, targets.length);
      updateSyncFloater();
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(SCAN_CONCURRENCY, targets.length) }, () => scanWorker()));
  } catch (error) {
    console.log("盘点阶段异常:", error);
  }
  if (!state.syncTask || state.syncTask.cancelling) stopped = true;

  // ── 第二段：汇总作品总数、一次定档，固定 6 路全局作品队列 ─────────────
  if (!stopped && state.syncTask) {
    const totalCandidates = scanResults.reduce((sum, item) => sum + item.candidates.length, 0);
    const threshold = Number((state.settings || {}).pixivDelayThreshold || 150);
    const delaySeconds = Number((state.settings || {}).pixivDelaySeconds ?? 1);
    const fetchMode = totalCandidates > threshold ? "serial" : "concurrent";
    state.syncTask.phase = "fetch";
    state.syncTask.fetchMode = fetchMode;
    state.syncTask.fetchTotal = totalCandidates;
    state.syncTask.fetchDone = 0;
    state.syncTask.activeItems = [];
    state.syncTask.label = totalCandidates
      ? (fetchMode === "serial" ? `正在抓取新作品（共 ${totalCandidates} 篇 · 每篇间隔 ${delaySeconds} 秒）` : `正在抓取新作品（共 ${totalCandidates} 篇 · 固定 6 路）`)
      : "没有新作品，正在收尾";
    updateSyncFloater();

    // 盘点时就没新作品的作者：走一次「空抓取」把上次同步时间补上（毫秒级、不会下载）。
    for (const { author, candidates } of scanResults) {
      if (stopped || !state.syncTask || state.syncTask.cancelling) break;
      if (candidates.length) continue;
      try { await invoke("sync_pixiv_novels", { authorId: author.id, startDate: "", endDate: "", novelUrl: "", candidates: [], fetchMode }); } catch { /* 收尾失败不打扰 */ }
      const row = state.syncTask.authors.find((item) => item.authorId === author.id);
      if (row) { row.status = "done"; row.note = row.note || "已是最新，无新作品"; }
      doneAuthors += 1;
      updateSyncFloater();
    }

    if (fetchMode === "serial" && !stopped) {
      let fetchBase = 0;
      for (const { author, candidates } of scanResults) {
        if (!state.syncTask || state.syncTask.cancelling) { stopped = true; break; }
        if (!candidates.length) continue;
        const row = state.syncTask.authors.find((item) => item.authorId === author.id);
        state.syncTask.authorId = author.id;
        state.syncTask.fetchBase = fetchBase;
        state.syncTask.fetchDone = fetchBase;
        if (row) { row.status = "running"; row.note = ""; row.title = ""; row.current = 0; row.total = candidates.length; }
        syncActiveAdd(state.syncTask, author.id, author.name);
        updateSyncFloater();
        let thisAdded = 0;
        let cancelledHere = false;
        let throttledHere = false;
        try {
          const result = await invoke("sync_pixiv_novels", { authorId: author.id, startDate: "", endDate: "", novelUrl: "", candidates, fetchMode: "serial" });
          downloaded += result.downloadedCount || 0;
          authorDownloads.set(author.id, (authorDownloads.get(author.id) || 0) + (result.downloadedCount || 0));
          thisAdded = (result.downloadedCount || 0) + (result.reusedPreviewCount || 0);
          if (result.failedCount) noteAuthorFailure(author, result.failedCount, failureReasonText(result.failedReasons, result.failedCount));
          cancelledHere = Boolean(result.cancelled);
          throttledHere = Boolean(result.throttled);
          if (cancelledHere) stopped = true;
          if (throttledHere) {
            stopped = true;
            throttledHit = true;
            addFailure(`${author.name}（疑似限流已停止）`);
          }
          if (row) {
            if (cancelledHere) { row.status = "cancelled"; row.note = "已终止"; }
            else if (throttledHere) { row.status = "throttled"; row.note = "疑似被限流，已提前停止"; }
            else {
              row.status = "done";
              row.note = `完成 · 下载 ${result.downloadedCount || 0} 篇${result.failedCount ? ` · ${result.failedCount} 篇失败` : ""}`;
            }
          }
        } catch (error) {
          noteAuthorFailure(author, 1, String(error));
          if (row) { row.status = "failed"; row.note = String(error); }
        }
        if (!cancelledHere && !throttledHere) fetchBase += candidates.length;
        else fetchBase = Math.min(state.syncTask.fetchDone || fetchBase, state.syncTask.fetchTotal || fetchBase);
        state.syncTask.fetchDone = fetchBase;
        if (!cancelledHere && !throttledHere) doneAuthors += 1;
        if (thisAdded > 0) anyAdded = true;
        syncActiveRemove(state.syncTask, author.id);
        updateSyncFloater();
        if (stopped) break;
      }
    } else if (fetchMode === "concurrent" && !stopped) {
      // 一篇一个任务，六个 worker 从同一个队列取 —— 所有作者的作品合成一个整体，
      // 固定 6 路，不再按作者数分名额。每篇结束前端 +1，进度就是作品数。
      try { await invoke("clear_pixiv_preview_cache"); } catch { /* 预览版 */ }
      const items = [];
      for (const { author, candidates, titles } of scanResults) {
        for (const novelId of candidates) {
          items.push({ author, novelId, title: (titles && titles.get(String(novelId))) || "" });
        }
      }
      state.syncTask.fetchTotal = items.length;
      const pendingByAuthor = new Map();
      scanResults.forEach(({ author, candidates }) => {
        if (candidates.length) pendingByAuthor.set(author.id, candidates.length);
      });
      const startedAuthors = new Set();
      let cursor = 0;
      const worker = async () => {
        for (;;) {
          if (!state.syncTask || state.syncTask.cancelling || stopped) return;
          const index = cursor++;
          if (index >= items.length) return;
          const { author, novelId, title } = items[index];
          const firstForAuthor = !startedAuthors.has(author.id);
          startedAuthors.add(author.id);
          const row = state.syncTask.authors.find((item) => item.authorId === author.id);
          if (row) { row.status = "running"; row.note = ""; }
          // 有标题就显示作品名；列表接口没给标题时退回作者名，不留空白
          syncActiveAdd(state.syncTask, novelId, title || author.name);
          updateSyncFloater();
          let thisAdded = 0;
          try {
            const result = await invoke("sync_pixiv_novels", {
              authorId: author.id,
              startDate: "",
              endDate: "",
              novelUrl: "",
              candidates: [novelId],
              fetchMode: "concurrent",
              maxConcurrency: 1,
              resetCancel: firstForAuthor,
            });
            downloaded += result.downloadedCount || 0;
            authorDownloads.set(author.id, (authorDownloads.get(author.id) || 0) + (result.downloadedCount || 0));
            thisAdded = (result.downloadedCount || 0) + (result.reusedPreviewCount || 0);
            if (result.failedCount) noteAuthorFailure(author, result.failedCount, failureReasonText(result.failedReasons, result.failedCount));
            if (result.cancelled) stopped = true;
            if (result.throttled) {
              stopped = true;
              throttledHit = true;
              addFailure(`${author.name}（疑似限流已停止）`);
            }
          } catch (error) {
            noteAuthorFailure(author, 1, String(error));
          }
          if (thisAdded > 0) anyAdded = true;
          syncActiveRemove(state.syncTask, novelId);
          state.syncTask.fetchDone = Math.min((state.syncTask.fetchDone || 0) + 1, state.syncTask.fetchTotal || 0);
          const left = (pendingByAuthor.get(author.id) || 1) - 1;
          pendingByAuthor.set(author.id, left);
          if (left <= 0) {
            doneAuthors += 1;
            if (row) { row.status = "done"; row.note = `完成 · 下载 ${resultDownloadedForAuthor(author.id)} 篇`; }
          }
          updateSyncFloater();
        }
      };
      await Promise.all(Array.from({ length: Math.min(6, items.length) }, () => worker()));
      // 收尾时把进度补满再撤浮层：否则最后几篇同时结束时，进度会停在 6/12 这种半截数字上
      if (state.syncTask) {
        state.syncTask.fetchDone = state.syncTask.fetchTotal || 0;
        updateSyncFloater();
      }
      try { await invoke("clear_pixiv_preview_cache"); } catch { /* 预览版 */ }
    }
  }

  unlisten();
  state.syncTask = null;
  await refreshAuthors();
  if (state.activeAuthor) {
    state.activeAuthor = state.authors.find((author) => author.id === state.activeAuthor.id) || state.activeAuthor;
    await refreshWorks();
  }
  render();
  fillWordCountsInBackground(true);

  for (const item of failedAuthors.values()) {
    const why = failureReasonText([...item.reasons], item.count);
    addFailure(`${item.name}（${item.count} 篇失败${why ? `：${why}` : ""}）`);
  }
  const head = stopped ? `批量同步已终止（完成 ${doneAuthors} / ${targets.length} 位作者）` : `已同步 ${doneAuthors} / ${targets.length} 位作者，共下载 ${downloaded} 篇`;
  const missingNote = missingAuthors.length
    ? `${missingAuthors.length} 位作者的主页在 Pixiv 上已经打不开了（多半已销号或封号，已跳过同步、卡片标灰）：${missingAuthors.slice(0, 3).join("、")}${missingAuthors.length > 3 ? " 等" : ""}`
    : "";
  if (failures.length) {
    const detail = failures.slice(0, 3).join("；");
    const tail = throttledHit ? "。疑似被 Pixiv 限流，建议过一会儿再同步，或把设置里的抓取间隔调大。" : "";
    toast(`${head}；${failures.length} 位有失败：${detail}${failures.length > 3 ? " 等" : ""}${tail}${missingNote ? `；${missingNote}` : ""}`, throttledHit ? "error" : "info");
  } else if (missingNote) {
    toast(`${head}；${missingNote}`, "info");
  } else {
    toast(stopped ? `${head}，共下载 ${downloaded} 篇` : head, stopped ? "info" : "success");
  }
}

async function cancelPixivSync() {
  if (!state.syncTask || state.syncTask.cancelling) return;
  state.syncTask.cancelling = true;
  // 按钮上的这句话得跟着任务走：整库任务（补简介 / 补齐插图 / 按收藏新增作者）的
  // 终止按钮文案本来就不是「终止同步」
  state.syncTask.label = state.syncTask.cancelBusyLabel || "正在终止同步";
  updateSyncFloater();
  // 批量同步时可能还没轮到任何作者，此时靠 cancelling 标记停止后续循环
  // cancelAuthorId 是给「整库补抓简介」这类没有具体作者的任务用的（后端用 0 当整库键）
  const targetIds = new Set();
  if (state.syncTask.authors) {
    // 两段式并行时可能同时有好几位在跑（v1.3.15）：全部都要发取消，漏掉的会继续跑完
    state.syncTask.authors.forEach((item) => {
      if (item.status === "checking" || item.status === "running") targetIds.add(item.authorId);
    });
  }
  const fallback = state.syncTask.cancelAuthorId !== undefined ? state.syncTask.cancelAuthorId : state.syncTask.authorId;
  if (fallback || fallback === 0) targetIds.add(fallback);
  for (const targetId of targetIds) {
    if (targetId || targetId === 0) await invoke("cancel_pixiv_sync", { authorId: targetId });
  }
}

// 作者别名：就地增删（不像作品标签那样关掉重开弹窗，避免丢掉表单里其它未保存的修改）
function aliasChips(aliases) {
  return String(aliases || "").split("|").map((alias) => alias.trim()).filter(Boolean)
    .map((alias, index) => `<span>${escapeHtml(alias)}<button type="button" title="删除别名" data-action="remove-author-alias" data-index="${index}">×</button></span>`)
    .join("");
}

function authorAliases() {
  return [...document.querySelectorAll("[data-author-alias] .tag-editor-list > span")].map((item) => item.firstChild.textContent.trim()).filter(Boolean);
}

function addAuthorAlias() {
  const input = document.querySelector("#alias-editor-input");
  const value = input?.value.trim();
  if (!input || !value) return;
  input.value = "";
  const aliases = authorAliases();
  if (aliases.some((alias) => alias.toLowerCase() === value.toLowerCase())) return;
  document.querySelector("[data-author-alias] .tag-editor-list")?.insertAdjacentHTML("beforeend", aliasChips(value));
  input.focus();
}

function removeAuthorAlias(index) {
  const chips = [...document.querySelectorAll("[data-author-alias] .tag-editor-list > span")];
  chips[index]?.remove();
}

async function importPixivCookie() {
  const path = await open({ multiple: false, directory: false, filters: [{ name: "Cookie", extensions: ["json", "txt"] }] });
  if (!path) return;
  // 读出来的 Cookie 直接填进框里 —— 和选目录同一类，得自己惊动自动保存（v1.3.18 补）
  applySettingsValue(document.querySelector('[name="pixivCookie"]'), await invoke("read_pixiv_cookie_file", { path }));
}

/** 软件内 Pixiv 登录窗（v1.3.51）。
 *
 * 开一扇窗让用户在里面登一次，后端盯着窗口里的 Cookie，抓到就能用的 PHPSESSID 就存好、
 * 把窗口关掉、回一条 `pixiv-login-state`。这里只负责开窗、把回话写进状态行、成功后填进框。
 * 手动粘贴那条老路一点都不动 —— 多一个入口，不多一条规矩。
 */
async function openPixivLogin(trigger) {
  const status = document.querySelector("#pixiv-login-state");
  const closeButton = document.querySelector('[data-action="close-pixiv-login"]');
  const idleText = trigger ? trigger.textContent : "";
  const setStatus = (text, tone) => {
    if (!status) return;
    status.hidden = !text;
    status.textContent = text || "";
    if (tone) status.dataset.tone = tone;
    else delete status.dataset.tone;
  };
  const restoreTrigger = () => {
    if (!trigger) return;
    trigger.disabled = false;
    trigger.textContent = idleText || "打开登录窗";
  };
  if (trigger) {
    trigger.disabled = true;
    trigger.textContent = "正在打开登录窗…";
  }
  let unlisten = null;
  try {
    unlisten = await listen("pixiv-login-state", (event) => {
      const payload = event.payload || {};
      const state = String(payload.state || "");
      setStatus(payload.message || "", state === "ok" ? "ok" : state === "waiting" ? "" : "warn");
      // 窗口开着的时候才留一个「关掉登录窗」的出口：万一窗子自己不听话，用户也走得掉
      if (closeButton) {
        const open = state === "waiting" || state === "opening";
        closeButton.hidden = !open;
        closeButton.disabled = !open;
      }
      if (state === "waiting") return;
      if (unlisten) {
        unlisten();
        unlisten = null;
      }
      restoreTrigger();
      if (state !== "ok") return;
      const field = document.querySelector('[name="pixivCookie"]');
      if (field && payload.cookie) applySettingsValue(field, payload.cookie);
      window.localStorage.removeItem(PIXIV_COOKIE_WARNING_DAY_KEY);
      toast(payload.message || "登录成功，Cookie 已经存好了。", "success");
    });
    await invoke("open_pixiv_login");
  } catch (error) {
    if (unlisten) unlisten();
    const text = String(error || "登录窗没打开");
    setStatus(text, "warn");
    toast(text, "error");
    restoreTrigger();
    if (closeButton) {
      closeButton.hidden = true;
      closeButton.disabled = true;
    }
  }
}

/** 手动关掉登录窗（v1.3.52）：窗口关掉之后盯窗线程会回一句 closed，状态行自己会更新。 */
async function closePixivLogin(trigger) {
  if (trigger) trigger.disabled = true;
  try {
    await invoke("close_pixiv_login");
    toast("登录窗关掉了", "info");
  } catch (error) {
    toast(String(error || "没能关掉登录窗"), "error");
  } finally {
    if (trigger) {
      trigger.disabled = false;
      trigger.hidden = true;
    }
  }
}

/** 设置表单 → 提交给后端的对象；校验不过就抛错（自动保存时把错误写到页脚，不弹 toast 打断输入） */
function collectSettings(form) {
  const values = Object.fromEntries(new FormData(form).entries());
  // 「自动创建作者目录」的开关已经撤了（v1.2.54）—— 行为恒为自动创建，
  // 存下去照样写 true，老库里那个设置项就不会把新行为顶回去
  values.autoCreateDirs = true;
  // 两个「自动同步作品」开关是纯勾选框，FormData 拿不到未勾选
  values.syncWorksOnNewAuthor = Boolean(form.querySelector('[name="syncWorksOnNewAuthor"]')?.checked);
  values.syncWorksOnStrayPromote = Boolean(form.querySelector('[name="syncWorksOnStrayPromote"]')?.checked);
  const unitBytes = { KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3 };
  // 「最小作品字数」（v1.2.89）：直接是**字符数**，不再有单位换算
  const minimumTextCount = Math.round(Number(values.minimumTextCount || 0));
  if (!Number.isFinite(minimumTextCount) || minimumTextCount < 0) throw new Error("请输入有效的最小作品字数");
  values.minimumTextCount = minimumTextCount;
  values.pixivDelayThreshold = Number(values.pixivDelayThreshold || 150);
  values.pixivDelaySeconds = Number(values.pixivDelaySeconds ?? 1);
  if (!Number.isInteger(values.pixivDelayThreshold) || values.pixivDelayThreshold < 1) throw new Error("抓取数量阈值至少为 1");
  if (!Number.isInteger(values.pixivDelaySeconds) || values.pixivDelaySeconds < 0 || values.pixivDelaySeconds > 60) throw new Error("抓取间隔请输入 0 到 60 的整数秒数");
  values.similarityThreshold = Number(values.similarityThreshold || 70);
  values.minSimilarityThreshold = Number(values.minSimilarityThreshold || 30);
  values.matchTitleLength = Number(values.matchTitleLength || 0);
  if (!Number.isInteger(values.matchTitleLength) || values.matchTitleLength < 0) throw new Error("匹配作品名长度请输入 0 或正整数（0 表示匹配完整作品名）");
  values.imageQuality = values.imageQuality === "original" ? "original" : "1200";
  values.syncImageFormat = values.syncImageFormat === "epub" ? "epub" : "html";
  // EPUB 插图压缩档（v1.3.44）：四档之一，后端认不出的一律按「不压」处理
  values.epubImageQuality = ["900", "1200", "1600"].includes(values.epubImageQuality) ? values.epubImageQuality : values.epubImageQuality === "off" ? "off" : "1200";
  // 搜索网站：编辑器那两列是同一个控件的两半，收成数组后把原始字段摘掉，别夹带进设置
  values.searchSites = collectSearchSites(form);
  delete values.searchSiteName;
  delete values.searchSiteUrl;
  // 自动更新：勾选框 + 一行一个的镜像列表
  values.autoCheckUpdate = Boolean(form.querySelector('[name="autoCheckUpdate"]')?.checked);
  values.updateMirrors = String(values.updateMirrors || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  // 简介判定的两组关键词（v1.2.46）：同样是"一行一个"
  const keywordLines = (raw) => String(raw || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  values.fullVersionKeywords = keywordLines(values.fullVersionKeywords);
  values.previewVersionKeywords = keywordLines(values.previewVersionKeywords);
  // 浏览历史：只是勾选框，FormData 拿不到未勾选的状态
  values.recordHistory = Boolean(form.querySelector('[name="recordHistory"]')?.checked);
  // 自动备份：勾选框 + 保留份数（范围与后端一致：1 到 50）
  values.autoBackupEnabled = Boolean(form.querySelector('[name="autoBackupEnabled"]')?.checked);
  // v1.3.53：PDF / Word 绑进库时自动转 EPUB（勾选框，FormData 拿不到未勾选状态）
  values.autoConvertEpub = Boolean(form.querySelector('[name="autoConvertEpub"]')?.checked);
  values.showHiddenDuplicates = Boolean(form.querySelector('[name="showHiddenDuplicates"]')?.checked);
  values.autoBackupKeep = Number(values.autoBackupKeep || 7);
  if (!Number.isInteger(values.autoBackupKeep) || values.autoBackupKeep < 1 || values.autoBackupKeep > 50) throw new Error("自动备份保留份数请输入 1 到 50 的整数");
  return values;
}

/** 把设置写进数据库，成功后刷新右键菜单用的缓存 */
async function persistSettings(form) {
  const values = collectSettings(form);
  await invoke("save_app_settings", { settings: values });
  // 右键菜单靠这份缓存，保存完立刻生效，不用重启
  state.searchSites = values.searchSites;
  // 其余设置也照进内存：不然「新建作者时同步其所有作品」这类开关得重启才认
  state.settings = { ...state.settings, ...values };
  return values;
}

/** 页脚那行状态：告诉用户「改动自己存了」，省得他到处找保存按钮 */
function setSettingsSaveState(text, kind = "idle") {
  const node = document.querySelector("#settings-save-state");
  if (!node) return;
  // 这行在**每次按键**时都会被调到，而 className 赋值即使和原来一模一样也会触发一次样式重算 ——
  // 先比一下再改，打字这一路就只剩一次字符串比较（v1.3.25）。
  const nextClass = `settings-save-state is-${kind}`;
  if (node.textContent !== text) node.textContent = text;
  if (node.className !== nextClass) node.className = nextClass;
}

/** 改动后防抖保存：边打字边写库太吵，停手半秒再落盘 */
function scheduleSettingsSave(form, delay = 500) {
  if (!form) return;
  window.clearTimeout(state.settingsSaveTimer);
  setSettingsSaveState("改动待保存…", "busy");
  state.settingsSaveTimer = window.setTimeout(() => flushSettingsSave(form), delay);
}

/** 立刻落盘（防抖到期，或弹窗要关了）。失败只写页脚不弹 toast —— 输入中途的半成品不该打断人 */
async function flushSettingsSave(form) {
  window.clearTimeout(state.settingsSaveTimer);
  state.settingsSaveTimer = 0;
  if (!form || !form.isConnected) return;
  try {
    const values = await persistSettings(form);
    state.settingsDirty = false;
    const time = new Date().toTimeString().slice(0, 8);
    setSettingsSaveState(`已自动保存 ${time}${values.searchSites.length ? `（${values.searchSites.length} 个搜索网站）` : ""}`, "done");
  } catch (error) {
    setSettingsSaveState(`没保存：${String(error)}`, "error");
  }
}

async function settingsModal() {
  // 只允许开一层（2026-10-12 用户截图报的：连点几次之后底部堆了一排「关闭」）。
  // 它是 async 的 —— 连着点两下会**同时**过下面那个 await、各开一层；而 closeModal()
  // 一次只关最上面那层，于是越关越多。两道闸：busy 挡「await 还没回来」那一下，
  // DOM 检查挡「已经开着了」。（下面没有整体重排缩进，只加了 try —— 免得动到几百行。）
  if (state.settingsModalBusy || document.getElementById("settings-form")) return;
  state.settingsModalBusy = true;
  try {
  const settings = await invoke("get_app_settings");
  showModal(modal("设置（自动保存）", `<div class="settings-copy"><form id="settings-form" class="settings-form">
  <section class="settings-group is-account">
    <h3 class="settings-group-head"><span class="settings-group-no">1</span>Pixiv 账号</h3>
    <div class="settings-fields is-single">
      <label>Pixiv Cookie <textarea name="pixivCookie" rows="3" placeholder="直接粘贴 Cookie，或从文件导入">${escapeHtml(settings.pixivCookie || "")}</textarea><span class="cookie-actions"><button type="button" class="quiet-button" data-action="open-pixiv-login">打开登录窗</button><button type="button" class="quiet-button" data-action="close-pixiv-login" hidden>关掉登录窗</button><button type="button" class="quiet-button" data-action="pick-pixiv-cookie">从文件导入</button></span><small class="pixiv-login-state" id="pixiv-login-state" hidden></small><small>仅保存 Pixiv 接口需要的 PHPSESSID 到数据库。不想自己找 Cookie 就点「打开登录窗」：在里面登一次账号，软件会把登录态接住并填到这里（登录态也留在本机，下次不用再登）。</small></label>
      <label>排除标签 <input name="excludedTags" value="${escapeHtml(settings.excludedTags || "")}" placeholder="标签A, 标签B"><small>用中英文逗号分隔。包含这些文字的 Pixiv 标签不会记录。</small></label>
      <div class="settings-slot" id="settings-slot-pixiv"></div>
    </div>
  </section>
  <section class="settings-group is-storage">
    <h3 class="settings-group-head"><span class="settings-group-no">2</span>文件与目录</h3>
    <div class="settings-fields is-single">
      <label>最小作品字数 <div class="size-input"><input name="minimumTextCount" type="number" min="0" step="1" value="${Math.max(0, Math.round(Number(settings.minimumTextCount || 0)))}"><span class="unit-fixed">字</span></div><small>导入文件夹和 Pixiv 同步时，会跳过小于这个字数的文本内容（按"去掉空白后的字符数"算）；文件夹不受此限制。</small></label>
      <label>预览版文件夹默认目录 <div class="path-input"><input name="defaultPreviewDir" value="${escapeHtml(settings.defaultPreviewDir || "")}" readonly><button type="button" class="quiet-button" data-action="pick-default-preview">选择目录</button></div></label>
      <label>完整版文件夹默认目录 <div class="path-input"><input name="defaultPurchasedDir" value="${escapeHtml(settings.defaultPurchasedDir || "")}" readonly><button type="button" class="quiet-button" data-action="pick-default-purchased">选择目录</button></div></label>
      <label>完整版自动匹配文件夹 <div class="path-input"><input name="autoGroupDir" value="${escapeHtml(settings.autoGroupDir || "")}" readonly><button type="button" class="quiet-button" data-action="pick-auto-group-dir">选择目录</button></div><small>将此文件夹（含其子文件夹）中的文件自动移动到对应作者的完整版文件夹中。同一本书匹配到多个作品时会列入手动选择，勾选几个作品就复制几份。</small></label>
      <label class="check-row"><input name="syncWorksOnNewAuthor" type="checkbox" ${settings.syncWorksOnNewAuthor ? "checked" : ""}><span>新建作者时同步其所有作品</span><small>手动新增作者、从 Pixiv 收藏新增作者时，只要这位作者有 Pixiv 主页，就自动把他的全部作品同步一遍（右下角有进度条，可随时终止）。<br>「添加散篇」不受这一项影响 —— 散篇只下你贴的那一篇，要不要转正由你决定。</small></label>
      <label class="check-row"><input name="syncWorksOnStrayPromote" type="checkbox" ${settings.syncWorksOnStrayPromote ? "checked" : ""}><span>散篇转正时同步其所有作品</span><small>把散篇作者转成正式作者时，只要他有 Pixiv 主页，就自动把他的全部作品同步一遍。</small></label>
    </div>
  </section>
  <section class="settings-group is-keyword">
    <h3 class="settings-group-head"><span class="settings-group-no">3</span>完整版 / 预览版判定<span class="settings-group-hint">抓取同步时用</span></h3>
    <div class="settings-fields is-single">
<div class="form-field">
  <small>同步时看作品简介里有没有这些词：命中<b>完整版关键词</b>就当完整版，命中<b>预览版关键词</b>就当预览版。一行一个，按需要增删。</small>
  <small>两组词都能命中时，<b>写得更长的那个说了算</b>。比如完整版填「全文放出」、预览版填「全文」：简介里有「全文放出」的判完整版，只有「全文」的判预览版 —— 「全文放出」相当于「全文」的特例。</small>
  <label>完整版关键词 <textarea name="fullVersionKeywords" rows="3" placeholder="全文放出">${escapeHtml((settings.fullVersionKeywords || []).join("\n"))}</textarea></label>
  <label>预览版关键词 <textarea name="previewVersionKeywords" rows="10" placeholder="购买">${escapeHtml((settings.previewVersionKeywords || []).join("\n"))}</textarea><small>赞助 / 售卖网站的域名也在这份清单里（fanbox、booth、爱发电那一批）—— 删掉某个就不再算预览信号。</small></label>
  <small>没命中任何关键词的，按<b>完整版</b>处理（和以前一样）。</small>
</div>
    </div>
  </section>
  <section class="settings-group is-match">
    <h3 class="settings-group-head"><span class="settings-group-no">4</span>匹配与关联</h3>
    <p class="settings-note">决定文件名怎么和作品对上号。「匹配标题」用相似度，「匹配角色」用下面的角色名列表。</p>
    <div class="settings-fields">
      <label>关联相似度阈值 <div class="threshold-input"><input name="similarityThreshold" type="number" min="0" max="100" value="${settings.similarityThreshold || 70}"><span>%</span></div><small>文件名与作品标题的相似度达到此值时自动关联。建议值：70-85。</small></label>
      <label>最小相似度阈值 <div class="threshold-input"><input name="minSimilarityThreshold" type="number" min="0" max="100" value="${settings.minSimilarityThreshold || 30}"><span>%</span></div><small>低于此值的匹配结果将被忽略。建议值：20-40。</small></label>
      <label>匹配作品名长度 <div class="threshold-input"><input name="matchTitleLength" type="number" min="0" step="1" value="${settings.matchTitleLength || 0}"><span>字</span></div><small>参与匹配时只取作品名的前 N 个字，超长作品名截取后再与文件名比对，能提高匹配率。填 0 或不填表示用完整作品名匹配。</small></label>
    </div>
    <div class="settings-fields is-single">
      <div class="form-field char-setting">
        <div class="char-setting-head"><span class="field-title">常见角色名列表</span><span class="settings-group-hint">「匹配角色」的依据</span><button type="button" class="quiet-button char-restore-button" data-action="restore-builtin-characters" title="把内置表里有、你库里没有的角色补回来；已改过的名字 / 别名、被停用的、自己加的都不动">恢复内置角色</button></div>
        <small>作品标题和文件名里出现这些角色名就算候选。按游戏分组，游戏名只负责归类、不参与匹配。内置 8 款热门游戏的热门角色，可以自己增删；点角色名可以临时停用（划掉的那个不参与匹配），点 × 删除。</small>
        <div id="character-editor" class="char-editor"></div><div class="char-add-row"><input id="character-add-game" list="character-game-list" placeholder="游戏名" autocomplete="off"><datalist id="character-game-list"></datalist><input id="character-add-name" placeholder="角色名" autocomplete="off"><input id="character-add-aliases" placeholder="别名，用 | 分隔（可留空）" autocomplete="off"><button type="button" class="quiet-button" data-action="add-character">添加角色</button></div><div class="char-add-row"><input id="character-add-new-game" placeholder="新建一个空的游戏分组" autocomplete="off"><button type="button" class="quiet-button" data-action="add-character-game">新建分组</button></div>
      </div>
    </div>
  </section>
  <section class="settings-group is-download">
    <h3 class="settings-group-head"><span class="settings-group-no">5</span>下载与图文</h3>
    <div class="settings-fields is-single">
      <label>配图画质 <select name="imageQuality"><option value="1200" ${(settings.imageQuality || "1200") === "1200" ? "selected" : ""}>1200 宽（推荐，每张约 1 MB）</option><option value="original" ${settings.imageQuality === "original" ? "selected" : ""}>原始画质（作者上传的原图，可能每张几 MB）</option></select><small>图文小说同步时下载正文配图用这一档。原图更清晰，但一篇的配图可能要几十到上百 MB。</small></label>
      <label>同步作品时图文小说自动保存为 <select name="syncImageFormat"><option value="epub" ${(settings.syncImageFormat || "epub") === "epub" ? "selected" : ""}>EPUB（电子书阅读器）</option><option value="html" ${settings.syncImageFormat === "html" ? "selected" : ""}>HTML（浏览器直接打开）</option></select><small>同步图文小说时只保留这一种阅读版：EPUB 适合推到手机 / 阅读器，HTML 双击就能用浏览器看。不会两种都存。</small></label>
      <div class="form-field">
        <label class="check-row"><input name="autoConvertEpub" type="checkbox" ${settings.autoConvertEpub === false ? "" : "checked"}><span>添加 PDF / Word 文件时自动转成 EPUB</span></label>
        <label class="check-row"><input name="showHiddenDuplicates" type="checkbox" ${settings.showHiddenDuplicates ? "checked" : ""}><span>显示已隐藏的重复作品（融合作者时自动隐藏的那些；勾上后列表和搜索里也会出现）</span></label>
        <small>新绑进库的文件如果是 PDF 或 Word，就在旁边转一份同名的 EPUB，作品的完整版随即指向它（源文件不动，也不删）。只影响之后新加的；库里原有的那些，用作品详情里的「格式转换」手动转。</small>
      </div>
      <label>Epub插图压缩 <select name="epubImageQuality"><option value="1200" ${(settings.epubImageQuality || "1200") === "1200" ? "selected" : ""}>长边 1200 + 质量 80（推荐，每张约 0.2 至 0.6 MB）</option><option value="1600" ${settings.epubImageQuality === "1600" ? "selected" : ""}>长边 1600 + 质量 85（清晰些，存得多一点）</option><option value="900" ${settings.epubImageQuality === "900" ? "selected" : ""}>长边 900 + 质量 75（最省空间）</option><option value="off" ${settings.epubImageQuality === "off" ? "selected" : ""}>不压（保留作者原图）</option></select><small>生成 EPUB 时按这一档压一遍插图；PNG 会转成 JPEG（包内引用一并改好），压完不比原来小的图保留原图。已经压过的书不会重复压，存量书在「批量维护」里的「Epub插图压缩」用同一档。<b>这一档和上面的「配图画质」是两回事</b>：配图画质管的是下载时存下来的原图，这里管的是塞进 EPUB 的那一份。</small></label>
    </div>
  </section>
  <section class="settings-group is-search">
    <h3 class="settings-group-head"><span class="settings-group-no">6</span>搜索网站</h3>
    <p class="settings-note">在作品卡上选中标题文字后右键，菜单里会多出这些网站的搜索入口，点一下就用系统浏览器打开它的搜索页。不填就没有这些入口。</p>
    <div class="settings-fields is-single">
      <div class="form-field search-site-setting">
        <div class="char-setting-head"><span class="field-title">网站列表</span><span class="settings-group-hint">右键菜单的搜索入口</span></div>
        <small>填网站名和它的搜索页网址。网址里<b>最后一个 <code>=</code> 后面就是搜索词的位置</b>，保存时会清掉那后面的内容——比如把 <code>https://xxx.com/search.php?kw=图</code> 填进来，之后搜索时就把「图」换成你选中的文字。可以填多个，右键菜单按这里的顺序列出。</small>
        <div id="search-site-editor" class="search-site-editor"></div>
        <div class="search-site-tools"><button type="button" class="quiet-button" data-action="add-search-site">添加网站</button></div>
      </div>
    </div>
  </section>
  <section class="settings-group is-maintain">
    <h3 class="settings-group-head"><span class="settings-group-no">7</span>维护与数据</h3>
    <div class="settings-fields is-single">
      <div class="form-field update-setting">
        <div class="char-setting-head"><span class="field-title">软件更新</span><span class="settings-group-hint">当前 v${APP_VERSION}</span></div>
        <small>查到新版本会把新版下载到程序所在的文件夹，下完自动重启到新版本——新版<b>覆盖同一个程序文件</b>，所以桌面快捷方式一直有效，不用每次重建。替换前的旧版会留一份 <code>.bak</code> 备着，新版启动不起来会自动回滚。你的作品文件和数据库都在旁边，不受影响。GitHub 直连不上时会自动换下面的加速镜像重试。</small>
        <div class="settings-button-row"><button type="button" class="quiet-button" data-action="check-update">检查更新</button><button type="button" class="quiet-button" data-action="open-release-page">打开发布页</button><button type="button" class="quiet-button" data-action="create-shortcut">创建桌面快捷方式</button></div>
        <label class="check-row"><input name="autoCheckUpdate" type="checkbox" ${settings.autoCheckUpdate === false ? "" : "checked"}><span>启动时自动检查新版本</span><small>关掉之后程序不会主动联网查版本，想更新时点上面的「检查更新」。</small></label>
        <details class="settings-fold">
          <summary class="settings-fold-head"><span class="field-title">更新加速镜像</span><span class="settings-group-hint">直连不上时用</span></summary>
          <div class="settings-fold-body">
            <label>镜像地址<textarea name="updateMirrors" rows="4" placeholder="https://ghproxy.net/">${escapeHtml((settings.updateMirrors || []).join("\n"))}</textarea><button type="button" class="quiet-button" data-action="reset-update-mirrors">恢复默认</button><small>一行一个。检查更新会同时问直连和这里所有镜像、取报出的最高版本，下载时按这个顺序挨个重试（地址直接接在 <code>https://github.com/...</code> 前面）。镜像失效时自己换一个即可，不用等新版。</small></label>
          </div>
        </details>
      </div>

      <div class="form-field update-setting">
        <div class="char-setting-head"><span class="field-title">浏览历史</span><span class="settings-group-hint">最多 500 条</span></div>
        <small>打开作品或阅读版时自动记一笔，按时间倒序排在左侧栏的「浏览历史」里。</small>
        <label class="check-row"><input name="recordHistory" type="checkbox" ${settings.recordHistory === false ? "" : "checked"}><span>记录浏览历史</span><small>关掉之后不再新增记录，已有的记录留着，随时可以手动清空。</small></label>
        <div class="settings-button-row"><button type="button" class="quiet-button" data-action="clear-history-settings">清空浏览历史</button></div>
      </div>
      <div class="form-field update-setting">
        <details class="settings-fold">
          <summary class="settings-fold-head"><span class="field-title">自动备份</span><span class="settings-group-hint">每天首次启动备一份</span></summary>
          <div class="settings-fold-body">
            <small>每天第一次打开软件时，自动把数据库备份到程序目录的 <code>data/backup/auto</code> 下，只保留最近几份、更早的自动清掉（<b>只删这个目录里自己生成的备份</b>，你手动导出的备份不会被动）。备份文件可以直接拿来恢复。</small>
            <label class="check-row"><input name="autoBackupEnabled" type="checkbox" ${settings.autoBackupEnabled === false ? "" : "checked"}><span>每天自动备份数据库</span></label>
            <label>保留最近 <div class="threshold-input"><input name="autoBackupKeep" type="number" min="1" max="50" value="${settings.autoBackupKeep || 7}"><span>份</span></div><small>1 到 50 份。</small></label>
            <div id="backup-list" class="backup-list"></div>
            <div class="settings-button-row"><button type="button" class="quiet-button" data-action="backup-now">${icon("database", 16)}立即备份一份</button></div>
          </div>
        </details>
      </div>
    </div>
    <div class="settings-fields is-single">
      <div class="settings-slot" id="settings-slot-maintain"></div>
    </div>
  </section>
  <section class="settings-group is-bulk">
    <h3 class="settings-group-head"><span class="settings-group-no">8</span>批量维护</h3>
    <div class="settings-fields is-single">
    <div class="menu-list settings-actions">
      <button type="button" data-action="backfill-synopses">${icon("info", 18)}补抓作品简介<span class="settings-action-hint">给同步过、但还没抓到简介的作品补一次（已经有简介的、上次确认过「作者没写简介」的都会跳过）</span></button>
      <button type="button" data-action="backfill-covers">${icon("image", 18)}补齐失效封面<span class="settings-action-hint">作品搬过家、目录被整理过之后，封面可能指向已经找不到的文件（卡片显示「暂无封面」）。这里按 Pixiv 作品 ID 重新取一次，下载到正文旁边</span></button>
      <button type="button" data-action="backfill-novel-images">${icon("image", 18)}补齐正文插图<span class="settings-action-hint">把「正文里有插图、却还只绑着 txt」的作品按设置里的阅读版格式（EPUB / HTML）重新生成并绑定，图直接打进电子书里；EPUB 生成后旁边多余的配图目录会送进回收站。一篇一篇请求，随时可以终止</span></button>
      <button type="button" data-action="scan-work-files">${icon("search", 18)}检查文件是否还在<span class="settings-action-hint">逐个核对绑定的文件，列出「数据库里有记录、硬盘上已经没了」的作品，并统计磁盘占用</span></button>
      <button type="button" data-action="relocate-lost-files">${icon("sync", 18)}重新定位丢失的文件<span class="settings-action-hint">换盘 / 搬过目录之后用：到您设置过的所有目录里按文件名找同名文件，找到唯一一个就重新绑上（先给预览，再动手）</span></button>
      <button type="button" data-action="clear-skipped-novels">${icon("archive", 18)}清空「太小跳过」记录<span class="settings-action-hint">同步时小于「最小文件大小」的作品会被记下来、下次直接跳过（省请求、也少招限流）。把最小文件大小调小之后点这里，让它们重新参与同步</span></button>
      <button type="button" data-action="clean-preview-versions">${icon("file", 18)}清理多余预览版<span class="settings-action-hint">已经有完整版的作品，预览版就不必留了；先给你看数量再动手</span></button>
      <button type="button" data-action="recount-all-word-counts">${icon("file", 18)}字数重算<span class="settings-action-hint">不看缓存，把全库每一篇的正文重新读一遍、按当前文件算字数。适合「在资源管理器里把同名文件换了一版」之后对不上数：卡片上的字数只会在「换了绑定路径」或「软件自己写了文件」时自动作废，你手动覆盖的文件它看不见</span></button>
      <button type="button" data-action="refresh-reading-image-counts">${icon("image", 18)}重算阅读版图片数<span class="settings-action-hint">扫描全库里绑定在 EPUB / HTML 上的作品，重新统计作品卡上的图片角标（数的是文件里的插图，不含封面）。绑定普通 txt 的作品不受影响</span></button>
      <button type="button" data-action="rescan-has-images">${icon("image", 18)}重新识别带图标记<span class="settings-action-hint">有些老作品文件里明明有插图，「带图版」却没勾上（老版本转换时没标）。这里逐篇看一遍文件，有插图的补上带图标记。只会往「有图」方向补，不会把标记取消；你以前手动关掉的那些也会被重新勾上</span></button>
      <button type="button" data-action="compress-epub-images">${icon("archive", 18)}Epub插图压缩<span class="settings-action-hint">把作品绑定的 EPUB 里的插图，按「下载与图文 → Epub插图压缩」那一档重新压一遍；原文件直接替换（不留备份），压完不比原来小的图保留原图，同一档压过的书会跳过，随时可以停止</span></button>
      <button type="button" data-action="export-backup">${icon("database", 18)}导出设置和数据<span class="settings-action-hint">把整个资料库存成一个 .db 文件（作品记录、绑定关系、设置全在里面），换电脑或出问题时可回滚</span></button>
      <button type="button" data-action="import-data-pick">${icon("upload", 18)}导入设置和数据<span class="settings-action-hint">只吃你自己用「导出设置和数据」存下来的那个 .db 文件（覆盖式导入、需重启）。别人的作品分享包不在这里导 —— 拖到下面那块去</span></button>
    </div>
    <div class="bind-drop-zone is-wide" id="import-drop-zone" data-action="import-data-pick" title="把作品分享包拖到这里：压缩包（.zip）或解压出来的文件夹都收，整库备份 .db 也收。点一下则是选压缩包">${icon("upload", 16)}<span>把作品分享包拖到这里 —— 压缩包、解压出来的文件夹都行（点一下是选压缩包）</span></div>
    </div>
  </section>  </section>
</form>`, `<span class="settings-save-state" id="settings-save-state"></span>`, "is-wide is-settings"));
  bindCharacterEditorInputs();
  await renderCharacterEditor();
  renderSearchSiteEditor(settings.searchSites || []);
  await renderBackups();
  } finally {
    state.settingsModalBusy = false;
  }
}

/** 搜索网站编辑器：一项一个网站（输入行 + 清洗后出现的说明），就地增删（重开弹窗会丢掉其它未保存的设置） */
function searchSiteRow(site = {}) {
  return `<div class="search-site-item">
    <div class="search-site-row">
      <input class="search-site-name" name="searchSiteName" value="${escapeHtml(site.name || "")}" placeholder="网站名，例如 书香" autocomplete="off">
      <input class="search-site-url" name="searchSiteUrl" value="${escapeHtml(site.url || "")}" placeholder="搜索页网址，搜索词位置留在最后一个 = 之后" autocomplete="off">
      <button type="button" class="icon-button search-site-remove" data-action="remove-search-site" title="删除这个网站">×</button>
    </div>
  </div>`;
}

/**
 * 常见的关键词参数名：Discuz 的 `srchtxt`（搜索表单字段）与 `kw`（结果页的高亮词），
 * 其它站常用 `q` / `wd` / `query` 之类。清洗时认出来，统一挪到网址最后一位。
 */
const SEARCH_KEYWORD_KEYS = ["srchtxt", "kw", "q", "wd", "word", "query", "keyword", "search", "text", "key"];

/**
 * 网址自动清洗（用户粘什么进来都往「能直接换词的搜索地址」上收，省得他自己改）：
 * 1. 扔掉 `searchid` —— 那是那一次搜索的结果缓存编号，留着换关键词结果也不会变，缓存过期还会失效；
 * 2. 关键词参数（Discuz 用 `srchtxt`）挪到最末一位，程序就按「最后一个 `=` 之后」的位置填搜索词；
 * 3. 其余参数**原样保留、原顺序**，像 `orderby=dateline&ascdesc=desc` 这种排序设置一个都不动，
 *    板块参数 `mod=forum` 之类也照旧；Discuz 缺 `searchsubmit=yes` 就补上（不补它不会真去搜）。
 * 认不出关键词位置（既不是结果页、也没有关键词参数）就退回老规矩：清掉最后一个 `=` 之后的内容。
 * 不像网址（不是 http/https 开头）原样返回，交给 collectSearchSites 去报错。
 */
function cleanSearchUrl(raw) {
  const text = String(raw || "").trim();
  if (!text || !/^https?:\/\//i.test(text)) return text;
  const hashAt = text.indexOf("#");
  const hash = hashAt >= 0 ? text.slice(hashAt) : "";
  const head = hashAt >= 0 ? text.slice(0, hashAt) : text;
  const markAt = head.indexOf("?");
  const path = markAt >= 0 ? head.slice(0, markAt) : head;
  const pieces = (markAt >= 0 ? head.slice(markAt + 1) : "").split("&").filter((piece) => piece.length);
  const isDiscuz = /search\.php$/i.test(path) || pieces.some((piece) => /^searchid=/i.test(piece));
  const kept = [];
  let keywordKey = "";
  let droppedSearchId = false;
  pieces.forEach((piece) => {
    const eq = piece.indexOf("=");
    const key = (eq >= 0 ? piece.slice(0, eq) : piece).trim().toLowerCase();
    if (key === "searchid") { droppedSearchId = true; return; }
    if (SEARCH_KEYWORD_KEYS.includes(key)) { keywordKey = key; return; }
    kept.push(piece);
  });
  if (!droppedSearchId && !keywordKey) {
    const index = text.lastIndexOf("=");
    return index >= 0 ? text.slice(0, index + 1) : text;
  }
  // Discuz 的搜索表单字段是 srchtxt（结果页那个 kw 只用来高亮，拿它搜不出结果）
  if (isDiscuz) keywordKey = "srchtxt";
  if (!keywordKey) keywordKey = "q";
  if (isDiscuz && !kept.some((piece) => /^searchsubmit=/i.test(piece))) kept.push("searchsubmit=yes");
  return `${path}?${kept.concat(`${keywordKey}=`).join("&")}${hash}`;
}

/** 清洗后在那一行下面留一句话：改动是程序做的，得让人看见改了什么、为什么 */
function searchUrlNote(before, after) {
  const text = /[?&]searchid=/i.test(String(before || ""))
    ? `已自动清掉 <code>searchid</code>（那一次搜索的缓存编号，换关键词结果也不会变，缓存过期还会失效），${keywordKeptText(after)}`
    : `已自动把关键词位置挪到最后一个 <code>=</code> 之后，${keywordKeptText(after)}`;
  return `<p class="search-site-hint">${text}</p>`;
}

/** 「排序、板块这些参数都留着」这句 —— 按清洗后的网址里到底还剩什么说，别空口保证 */
function keywordKeptText(url) {
  const query = String(url || "").split("?")[1] || "";
  const others = query.split("&").filter((piece) => piece && !SEARCH_KEYWORD_KEYS.some((key) => new RegExp(`^${key}=`, "i").test(piece)));
  return others.length ? "排序、板块这些参数都保留着。" : "";
}

/**
 * 把某一行网址的输入框就地清洗掉（不重渲染整行，否则光标会丢）。
 * 输入框里的值被程序改了，必须写回 DOM —— 存库读的就是 DOM 里的值。
 */
function cleanSearchUrlInput(input) {
  const item = input?.closest?.(".search-site-item");
  if (!item) return "";
  const before = input.value.trim();
  const after = cleanSearchUrl(before);
  if (!after || after === before) return after;
  input.value = after;
  item.querySelectorAll(".search-site-hint").forEach((node) => node.remove());
  item.insertAdjacentHTML("beforeend", searchUrlNote(before, after));
  return after;
}

function renderSearchSiteEditor(sites) {
  const box = document.querySelector("#search-site-editor");
  if (!box) return;
  // 老版本存下来的网址可能还带着 searchid：渲染时就清洗掉，并记下原始值好给一句说明
  const rows = sites.map((site) => {
    const url = cleanSearchUrl(site.url);
    return { name: site.name, url, before: url === site.url ? "" : site.url };
  });
  box.innerHTML = rows.length
    ? rows.map((site) => searchSiteRow(site)).join("")
    : `<p class="search-site-empty">还没配搜索网站，点下面的「添加网站」加一个。</p>`;
  const items = box.querySelectorAll(".search-site-item");
  rows.forEach((site, index) => {
    if (site.before) items[index]?.insertAdjacentHTML("beforeend", searchUrlNote(site.before, site.url));
  });
  // 行是刚造出来的，删除按钮还没挂事件（[data-action] 是逐个绑的），重新走一遍
  bindEvents();
  // 真改过值就静默落盘：不清掉 searchid，用户点搜索等于白点（换什么词结果都一样）
  if (rows.some((site) => site.before)) scheduleSettingsSave(document.querySelector("#settings-form"), 0);
}

function addSearchSiteRow() {
  const box = document.querySelector("#search-site-editor");
  if (!box) return;
  box.querySelector(".search-site-empty")?.remove();
  box.insertAdjacentHTML("beforeend", searchSiteRow());
  bindEvents();
  box.lastElementChild?.querySelector(".search-site-name")?.focus();
}

/** 提交前把编辑器里的网站收成数组：顺手清洗网址，空行忽略，填了一半的直接报错，别默默丢掉 */
function collectSearchSites(form) {
  const data = new FormData(form);
  const names = data.getAll("searchSiteName").map((value) => String(value));
  const urls = data.getAll("searchSiteUrl").map((value) => String(value));
  const sites = [];
  names.forEach((rawName, index) => {
    const name = rawName.trim();
    const url = cleanSearchUrl(urls[index] || "");
    if (!name && !url) return;
    if (!name) throw new Error(`第 ${index + 1} 个搜索网站还没填网站名`);
    if (!url) throw new Error(`搜索网站「${name}」还没填搜索页网址`);
    if (!/^https?:\/\//i.test(url)) throw new Error(`搜索网站「${name}」的网址需要以 http:// 或 https:// 开头`);
    if (!url.includes("=")) throw new Error(`搜索网站「${name}」的网址里要带上一个 = ，它后面就是搜索词的位置`);
    sites.push({ name, url });
  });
  return sites;
}

/** 用某个搜索网站搜选中的文字：网址由后端按同一套规则拼好并打开系统浏览器 */
async function runSearchSite(url, keyword) {
  const text = String(keyword || "").trim();
  if (!text) { toast("没有可搜索的文字", "info"); return; }
  const target = await invoke("open_search_site", { url, keyword: text });
  closeModal();
  toast(`已在浏览器打开搜索页：${target}`, "success");
}

/** 右键菜单里点「去添加」：直接开设置面板、滚到「搜索网站」那一块，光标落在输入框上 */
async function openSearchSettings() {
  closeModal();
  await settingsModal();
  const box = document.querySelector("#search-site-editor");
  if (!box) return;
  box.closest(".settings-group")?.scrollIntoView({ block: "start", behavior: "smooth" });
  if (box.querySelector(".search-site-row")) box.querySelector(".search-site-name")?.focus();
  else addSearchSiteRow();
}

/**
 * 把 `list_characters` 的分组摊平成匹配用索引：只收启用中的角色名与别名，长名排前面。
 * 长名优先是为了「先认长的」—— 不然短的先命中，长名字就永远显示不出来。
 */
function buildCharacterIndex(groups) {
  const index = [];
  (groups || []).forEach((group) => {
    (group.characters || []).forEach((entry) => {
      if (!entry.enabled) return;
      const name = String(entry.name || "").trim();
      if (name) index.push(name);
      String(entry.aliases || "").split("|").forEach((alias) => {
        const value = alias.trim();
        if (value && value !== name) index.push(value);
      });
    });
  });
  index.sort((left, right) => right.length - left.length);
  return [...new Set(index)];
}

/** 启动时建一次索引。读失败就当没有角色表（封面不显示角色名），绝不拦启动。 */
async function loadCharacterIndex() {
  try {
    state.characters = await invoke("list_characters");
  } catch (error) {
    console.log("角色表读取失败，封面角色名先不显示:", error);
    state.characterIndex = [];
    return;
  }
  state.characterIndex = buildCharacterIndex(state.characters);
}

/** 一个角色分组里的 chip（停用的划掉但仍占位，方便随时恢复）。
 *
 * 抽出来是因为**折叠着的分组不预先铺** —— 展开时才调它（见 fillCharacterChips）。
 * 用户 2026-10-15 报「设置里所有输入框都很卡」：他有 632 个角色，设置弹窗里
 * 光角色就铺出 1400+ 节点，每次输入的样式重算都要过一遍这些节点。
 */
function characterChipsHtml(group) {
  const chips = group.characters.map((entry) => characterChipHtml(entry)).join("");
  const empty = group.characters.length ? "" : `<span class="char-empty">还没有角色，用上面的"添加角色"往里加</span>`;
  return chips + empty;
}

/** 展开某个折叠的角色分组时，才把它的 chip 铺进去（铺完要重绑事件，元素是新造的）。 */
function fillCharacterChips(details) {
  if (details.dataset.filled) return;
  const group = (state.characters || []).find((entry) => entry.game === (details.dataset.game || ""));
  if (!group) return;
  details.dataset.filled = "true";
  // 角色片：一次最多先铺 20 个 —— 632 个角色的库，铺满一组就能把弹窗顶到几百节点，
  // 那正是用户实测「开始卡」的量级。剩下的让他用上面的搜索框找。
  const LIMIT = 20;
  const shown = group.characters.slice(0, LIMIT);
  const rest = group.characters.length - shown.length;
  // v1.3.29：**分组管理那三件也在这里才插** —— 折叠态一个分组只占一行标题。
  // `renameCharacterGame` 是从按钮往上找 `.char-group-tools` 取输入框的，放这儿不影响。
  details.insertAdjacentHTML(
    "beforeend",
    `<div class="char-chips">${characterChipsHtml({ ...group, characters: shown })}${rest > 0 ? `<span class="char-more-note">还有 ${rest} 个 —— 用上面的搜索框找更快</span>` : ""}</div>
    <div class="char-group-tools">
      <input class="char-game-name" value="${escapeHtml(group.game)}" aria-label="分组名">
      <button type="button" class="quiet-button" data-action="rename-character-game" data-game="${escapeHtml(group.game)}">重命名分组</button>
      <button type="button" class="quiet-button danger-text-button" data-action="delete-character-game" data-game="${escapeHtml(group.game)}">删除整个分组</button>
    </div>`,
  );
  bindEvents();
}

/** 给角色编辑器的分组挂「展开才铺 chip」的监听。
 *
 * `toggle` 事件**不冒泡**，所以只能在捕获阶段挂一次（挂在容器上，不管重建多少回都管用）。
 */
function bindCharacterChipLazyFill() {
  const box = document.querySelector("#character-editor");
  if (!box || box.dataset.lazyBound) return;
  box.dataset.lazyBound = "true";
  box.addEventListener("toggle", (event) => {
    const details = event.target;
    if (!details?.matches?.("details.char-group") || !details.open) return;
    fillCharacterChips(details);
  }, true);
}

/** 「显示角色名」开关只切一个 body 类：CSS 靠它把角色名条常显，不用重绘整页。 */
function applyCharacterNameDisplay() {
  document.body.classList.toggle("show-character-names", Boolean(state.showCharacterNames));
}

/** 常见角色名列表编辑器：就地更新 DOM，绝不动设置弹窗本身（重开会丢未保存的设置） */
async function renderCharacterEditor() {
  const box = document.querySelector("#character-editor");
  if (!box) return;
  let groups = [];
  try {
    groups = await invoke("list_characters");
  } catch (error) {
    box.innerHTML = `<p class="read-only-note">角色列表读取失败：${escapeHtml(String(error))}</p>`;
    return;
  }
  state.characters = groups;
  // 角色增删改都从这里过一遍，顺手把封面匹配用的索引也重建（不用再单独拉一次）
  state.characterIndex = buildCharacterIndex(groups);
  const total = groups.reduce((sum, group) => sum + group.characters.length, 0);
  const gameList = document.querySelector("#character-game-list");
  if (gameList) gameList.innerHTML = groups.map((group) => `<option value="${escapeHtml(group.game)}"></option>`).join("");
  if (!groups.length) {
    box.innerHTML = `<p class="read-only-note">还没有角色名，先在下面新建一个游戏分组。</p>`;
    return;
  }
  // v1.3.30：这里**不再有「管理常见角色名（N 个）」那个中间按钮** ——
  // 用户实测（v1.3.29）确认展开态本身不卡，那就没必要先拿一个按钮拦一道（用户要求"像之前就行了"）。
  // 真正管用的是下面这套懒加载：分组默认全折叠、展开一组才铺（≤20 个）、搜索框跨分组平铺。
  box.dataset.total = String(total);
  // v1.3.28 重新设计（用户：「展开常用角色后还是会卡，需要重新设计」）：
  // 原则是**任何一次铺进 DOM 的角色元素都控制在几十个以内** —— 632 个角色全铺出来，
  // 设置面板每次按键的样式重算都要过那几百个节点，那正是卡感的来源。
  //  · 分组全部默认折叠（原来第一个默认展开，一进去就是 45 个）；
  //  · 给一个搜索框：输关键词跨分组平铺匹配（最多 50 条），632 个里找人不用翻；
  //  · 展开某个分组时最多先铺 20 个（见 fillCharacterChips）。
  box.innerHTML = `<div class="char-editor-head">
      <input id="character-filter" class="character-filter" type="search" placeholder="搜游戏名 / 角色名…" autocomplete="off" value="${escapeHtml(box.dataset.filter || "")}">
      <span class="char-total">共 ${total} 个</span>
    </div>
    <div id="character-list">${characterListHtml(groups, box.dataset.filter || "")}</div>`;
  // 新生成的 chip / 分组按钮需要重新挂事件（元素是新造的，dataset.bound 会重新生效）
  bindEvents();
  // 折叠着的分组等展开再铺 chip（v1.3.23）
  bindCharacterChipLazyFill();
  // 搜索框（v1.3.28）
  bindCharacterFilter(groups);
}

/**
 * 角色列表主体（v1.3.28）—— 两种形态：
 *  · 没输关键词：只列**分组标题**（全部折叠，几十个节点），点开某一组才铺它里面的角色；
 *  · 输了关键词：跨分组平铺匹配到的角色（**最多 50 条**），省得在 632 个里翻。
 *
 * 之所以不是"一次铺完"，见上面 `renderCharacterEditor` 里的说明。
 */
function characterListHtml(groups, keyword) {
  const needle = String(keyword || "").trim().toLowerCase();
  if (!needle) {
    return groups
      .map((group) => {
        const enabledCount = group.characters.filter((entry) => entry.enabled).length;
        // v1.3.29：**折叠态这一组只占一行标题** —— 连「分组名输入框 / 重命名 / 删除」这三件
        // 也等展开时才插（见 fillCharacterChips）。用户实测「所有分组都折叠了还是卡」：
        // 十七八个分组各带一个输入框加两个按钮，五十来个控件常驻在 DOM 里，
        // 折叠着不显示也照样参与每次按键的样式计算。
        return `<details class="char-group" data-game="${escapeHtml(group.game)}">
      <summary><strong>${escapeHtml(group.game)}</strong><span class="char-count">${enabledCount}/${group.characters.length}</span></summary>
    </details>`;
      })
      .join("");
  }
  const hits = [];
  for (const group of groups) {
    const gameHit = group.game.toLowerCase().includes(needle);
    for (const entry of group.characters) {
      const aliasHit = String(entry.aliases || "").toLowerCase().includes(needle);
      if (gameHit || entry.name.toLowerCase().includes(needle) || aliasHit) {
        hits.push({ game: group.game, entry });
      }
    }
  }
  if (!hits.length) {
    return `<p class="read-only-note">没有匹配「${escapeHtml(keyword)}」的角色。</p>`;
  }
  const LIMIT = 50;
  const shown = hits.slice(0, LIMIT);
  const note =
    hits.length > LIMIT
      ? `匹配 ${hits.length} 个，先显示前 ${LIMIT} 个 —— 再输几个字缩小范围`
      : `匹配 ${hits.length} 个`;
  return `<div class="char-chips">${shown.map(({ game, entry }) => characterChipHtml(entry, game)).join("")}</div><p class="char-more-note">${note}</p>`;
}

/** 一个角色名「片」（点它停用/启用，右边小叉删除）。搜索结果里带上所属游戏名当提示。 */
function characterChipHtml(entry, game = "") {
  const title = entry.aliases ? `别名：${entry.aliases}` : entry.name;
  const prefix = game ? `${game} · ` : "";
  return `<span class="char-chip ${entry.enabled ? "" : "is-off"}" data-action="toggle-character" data-id="${entry.id}" title="${escapeHtml(prefix + title)}（点击${entry.enabled ? "停用" : "启用"}）">${escapeHtml(entry.name)}<button type="button" class="char-chip-remove" data-action="delete-character" data-id="${entry.id}" title="删除这个角色">×</button></span>`;
}

/**
 * 角色搜索框（v1.3.28）：只重画 `#character-list`，**搜索框本身不动**（动了光标会跳），
 * 再套一层防抖 —— 免得边打字边重画列表。
 */
function bindCharacterFilter(groups) {
  const input = document.querySelector("#character-filter");
  if (!input || input.dataset.filterBound) return;   // ⚠️ 别占用 dataset.bound（那是 [data-action] 专用标记）
  input.dataset.filterBound = "true";
  let timer = 0;
  input.addEventListener("input", () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      const box = document.querySelector("#character-editor");
      const list = document.querySelector("#character-list");
      if (!box || !list) return;
      box.dataset.filter = input.value;
      list.innerHTML = characterListHtml(groups, input.value);
      bindEvents();
    }, 250);
  });
}
function bindCharacterEditorInputs() {
  const bind = (selector, run) => {
    const input = document.querySelector(selector);
    if (!input) return;
    input.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      run();
    });
  };
  bind("#character-add-game", addCharacter);
  bind("#character-add-name", addCharacter);
  bind("#character-add-aliases", addCharacter);
  bind("#character-add-new-game", addCharacterGame);
}

async function addCharacter() {
  const gameInput = document.querySelector("#character-add-game");
  const nameInput = document.querySelector("#character-add-name");
  const aliasInput = document.querySelector("#character-add-aliases");
  if (!gameInput || !nameInput) return;
  const game = gameInput.value.trim();
  const name = nameInput.value.trim();
  const aliases = aliasInput ? aliasInput.value.trim() : "";
  if (!game) { toast("请先填游戏名（可以从下拉里选已有的分组）", "info"); gameInput.focus(); return; }
  if (!name) { toast("请填角色名", "info"); nameInput.focus(); return; }
  try {
    await invoke("add_character", { game, name, aliases });
    nameInput.value = ""; if (aliasInput) aliasInput.value = "";
    await renderCharacterEditor();
    nameInput.focus();
    toast(`已添加「${name}」到「${game}」`, "success");
  } catch (error) {
    toast(`添加失败：${error}`, "error");
  }
}

async function addCharacterGame() {
  const input = document.querySelector("#character-add-new-game");
  if (!input) return;
  const game = input.value.trim();
  if (!game) { toast("请填游戏名", "info"); input.focus(); return; }
  try {
    await invoke("add_character_game", { game });
    input.value = "";
    await renderCharacterEditor();
    toast(`已新建分组「${game}」`, "success");
  } catch (error) {
    toast(`新建分组失败：${error}`, "error");
  }
}

async function toggleCharacter(id) {
  const entry = (state.characters || []).flatMap((group) => group.characters).find((item) => item.id === id);
  if (!entry) return;
  try {
    await invoke("update_character", { id, name: entry.name, aliases: entry.aliases, enabled: !entry.enabled });
    await renderCharacterEditor();
  } catch (error) {
    toast(`修改失败：${error}`, "error");
  }
}

async function deleteCharacter(id) {
  const entry = (state.characters || []).flatMap((group) => group.characters).find((item) => item.id === id);
  try {
    await invoke("delete_character", { id });
    await renderCharacterEditor();
    toast(`已删除「${entry ? entry.name : "该角色"}」`, "success");
  } catch (error) {
    toast(`删除失败：${error}`, "error");
  }
}

function deleteCharacterGame(game) {
  confirmAction("确认删除分组", `会删掉「${game}」分组里的所有角色名，作品本身不受影响。`, "删除分组", async () => {
    try {
      await invoke("delete_character_game", { game });
      await renderCharacterEditor();
      toast(`已删除分组「${game}」`, "success");
    } catch (error) {
      toast(`删除失败：${error}`, "error");
    }
  }, true);
}

// 「恢复内置角色」：把内置表里有、这个库里没有的角色补回来。
// 只补缺失的条目 —— 已改过的名字 / 别名、被停用的、自己加的，都不动（后端是只插不改）。
function restoreBuiltinCharacters() {
  confirmAction("恢复内置角色", "会把内置表里有、你库里没有的角色补回来。已经改过的名字 / 别名、被停用的，以及你自己加的角色都不会动。", "恢复", async () => {
    try {
      const restored = await invoke("restore_builtin_characters");
      await renderCharacterEditor();
      if (restored > 0) toast(`已补回 ${restored} 个内置角色`, "success");
      else toast("没有需要补回的角色：内置里的都已经在库里", "info");
    } catch (error) {
      toast(`恢复失败：${error}`, "error");
    }
  }, true);
}

async function renameCharacterGame(game, button) {
  const row = button.closest(".char-group-tools");
  const input = row ? row.querySelector(".char-game-name") : null;
  if (!input) return;
  const next = input.value.trim();
  if (!next) { toast("分组名不能为空", "info"); return; }
  if (next === game) return;
  try {
    await invoke("rename_character_game", { game, next });
    await renderCharacterEditor();
    toast(`分组「${game}」已改名为「${next}」`, "success");
  } catch (error) {
    toast(`重命名失败：${error}`, "error");
    input.value = game;
  }
}

/* ============================ 软件自动更新（v1.0.0） ============================
 * 便携版没有安装器，所以「更新」就是：问发布页要最新版本号 → 把新 exe 下到程序旁边
 * 落成固定的 `PixivNovelDownloader.exe.new` → 进程退出后由自复制出来的替换器覆盖正式文件
 * （旧版留 `.bak`，新版起不来自动回滚）。文件名固定，桌面快捷方式一次钉好就长期有效。
 * 版本探测、镜像回退、下载、文件校验全在 Rust 侧，这里只负责把状态摆给用户看。
 */

/** 点了「忽略此版本」记在这里：同一个版本不再提示，出了新的照旧提示 */
const UPDATE_IGNORED_KEY = "pixiv_update_ignored_version";
/** 发布页与最常用的一条镜像：连 Rust 侧还没探测出结果时也能点「打开发布页」 */
const RELEASE_PAGE_URL = "https://github.com/fromzero1501/pixiv-novel-downloader/releases";
const DEFAULT_UPDATE_MIRROR = "https://ghproxy.net/";

function ignoredUpdateVersion() {
  try { return localStorage.getItem(UPDATE_IGNORED_KEY) || ""; } catch { return ""; }
}

function ignoreUpdateVersion(version) {
  // 隐私模式下 localStorage 会抛，忽略就好
  try { localStorage.setItem(UPDATE_IGNORED_KEY, version); } catch { /* 忽略 */ }
}

function hasUpdateReady() {
  return Boolean(state.update?.hasUpdate);
}

/** 手动点「检查更新」和启动时的静默检查共用；失败返回 null（静默模式下不打扰用户） */
async function checkForUpdate({ silent = false } = {}) {
  try {
    const result = await invoke("check_for_update");
    state.update = result;
    render();
    if (!result.hasUpdate) {
      state.updateNotes = null;
      if (!silent) toast(`已经是最新版（v${result.currentVersion}）`, "success");
      return result;
    }
    // 有新版才顺带去取更新说明（异步，不挡提示）；被忽略的版本也取，
    // 因为左下角角标还在，用户随时可能点开看
    void loadUpdateNotes(result.latestVersion);
    if (silent && ignoredUpdateVersion() === result.latestVersion) return result;
    toast(`发现新版本 v${result.latestVersion}，点左下角版本号查看`, "success");
    return result;
  } catch (error) {
    if (!silent) toast(`检查更新失败：${String(error)}`, "error");
    return null;
  }
}

/**
 * 左侧栏底部的版本号（就在「设置」按钮上方）。三种形态：
 *
 *  1. **正在检查**（刚手点了它）→「检查中…」+ 禁用。探测要并发问直连和几个镜像，
 *     几秒才回结果，没有当场回执会让人以为没点上；
 *  2. **已经查到新版** → 高亮「↑ vX.Y.Z」，点开更新弹窗（**确认后才下载**）；
 *  3. **平时** → 版本号本身，但**照样可以点**：点它就等于「检查更新」
 *     （2026-10-05 用户要求。以前这里是一行不可点的灰字，想查更新得进设置翻）。
 *     查到新版会自动把更新确认框摆出来，没查到就提示已是最新版。
 */
function appVersionBadge() {
  if (state.updateChecking) {
    return `<button class="app-version is-checking" disabled title="正在检查更新…">检查中…</button>`;
  }
  if (hasUpdateReady()) {
    return `<button class="app-version is-update-ready" title="有新版本 v${escapeHtml(state.update.latestVersion)}，点这里更新" data-action="open-update">↑ v${escapeHtml(state.update.latestVersion)}</button>`;
  }
  return `<button class="app-version" title="当前 v${APP_VERSION}，点一下检查更新" data-action="check-update-badge">v${APP_VERSION}</button>`;
}

function humanSize(bytes) {
  if (!bytes) return "大小未知";
  const megabytes = bytes / 1024 / 1024;
  return megabytes >= 1 ? `${megabytes.toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function updateProgressPercent() {
  const progress = state.updateProgress;
  if (!progress?.total) return 0;
  return Math.min(100, Math.round((progress.received / progress.total) * 100));
}

/**
 * 更新说明只在「确实查到新版」时才去取一次，取回后填进更新弹窗，
 * 用户不用为了看更新内容再开一次浏览器。
 */
async function loadUpdateNotes(version) {
  if (!version) return;
  const cached = state.updateNotes;
  if (cached?.version === version && cached.state === "ready") return;
  if (cached?.version === version && cached.state === "loading") return;
  state.updateNotes = { version, state: "loading" };
  refreshUpdateNotesDom();
  try {
    const result = await invoke("fetch_release_notes", { version });
    // 期间又检查出别的版本了就别覆盖
    if (state.updateNotes?.version !== version) return;
    state.updateNotes = {
      version,
      state: "ready",
      title: result?.title || "",
      notes: result?.notes || "",
      source: result?.source || "",
    };
  } catch (error) {
    if (state.updateNotes?.version !== version) return;
    state.updateNotes = { version, state: "error", error: String(error) };
  }
  refreshUpdateNotesDom();
}

/** 更新说明那一块。取不到就老实说取不到，别留个空白框 */
function updateNotesSection() {
  const info = state.updateNotes;
  const latest = state.update?.latestVersion;
  if (!info || info.version !== latest) {
    return `<div class="update-notes is-loading">正在获取更新说明…</div>`;
  }
  if (info.state === "loading") {
    return `<div class="update-notes is-loading">正在获取更新说明…</div>`;
  }
  if (info.state === "ready") {
    return `<div class="update-notes">
        <p class="update-notes-title">${escapeHtml(info.title || `v${info.version}`)}</p>
        <pre class="update-notes-text">${escapeHtml(info.notes)}</pre>
        <p class="update-notes-source">更新说明来自发布页${info.source ? `（${escapeHtml(info.source)}）` : ""}</p>
      </div>`;
  }
  return `<div class="update-notes is-empty">没能取到更新说明，点下面的「打开发布页」可以在网页上看。</div>`;
}

/** 说明是异步到的，只替换这一块，不重开弹窗（重开会闪、也会丢掉下载进度） */
function refreshUpdateNotesDom() {
  const holder = document.querySelector("#update-notes-holder");
  if (!holder) return;
  holder.innerHTML = updateNotesSection();
}

function updateModal() {
  const info = state.update || {};
  const asset = info.asset;
  const downloading = state.updateDownloading;
  const progress = state.updateProgress || { received: 0, total: asset?.size || 0, source: "" };
  const missingAsset = info.hasUpdate && !asset;
  const body = `
    <div class="update-panel">
      <p class="update-versions">当前 <strong>v${escapeHtml(info.currentVersion || APP_VERSION)}</strong> → 最新 <strong>v${escapeHtml(info.latestVersion || "?")}</strong></p>
      <div id="update-notes-holder">${updateNotesSection()}</div>
      <p class="update-note">升级包会下载到程序所在的文件夹，下载完自动重启到新版本；<strong>新版覆盖同一个程序文件，桌面快捷方式不用重建</strong>。旧版会留一份 <code>.bak</code> 备着，新版启动不起来会自动回滚。你的作品文件和数据库都在旁边，不受影响。</p>
      ${asset ? `<p class="update-source">安装包：${escapeHtml(asset.name)}（${humanSize(asset.size)}）<br>下载顺序：直连 GitHub${asset.urls.length > 1 ? ` → ${asset.urls.length - 1} 个加速镜像` : ""}，一个失败自动换下一个<br>版本号探测来源：${escapeHtml(info.source || "未知")}</p>` : ""}
      ${missingAsset ? `<div class="note-warn">这次发布里没有找到可自动下载的安装包，请点下面的「打开发布页」手动下载。</div>` : ""}
      <div class="update-progress ${downloading ? "" : "is-hidden"}" id="update-progress-box">
        <progress value="${progress.received || 0}" max="${progress.total || 1}"></progress>
        <span class="update-progress-label">${updateProgressPercent()}% · 正在从 ${escapeHtml(progress.source || "…")} 下载</span>
      </div>
    </div>`;
  const footer = info.hasUpdate
    ? `<button class="quiet-button" data-action="ignore-update" data-version="${escapeHtml(info.latestVersion)}">忽略此版本</button>
       <span class="footer-spacer"></span>
       <button class="quiet-button" data-action="open-release-page">打开发布页（镜像）</button>
       <button class="quiet-button" data-action="open-release-direct-page">GitHub 直连</button>
       <button class="primary-button" data-action="start-update" ${asset && !downloading ? "" : "disabled"}>${downloading ? "正在下载…" : "立即更新"}</button>`
    : `<span class="footer-spacer"></span><button class="quiet-button" data-action="close-modal">关闭</button>`;
  return modal("软件更新", body, footer, "is-roomy");
}

function openUpdateModal() {
  // 兜底：不管从哪条路进来的，没取过更新说明就现取一份
  if (state.update?.latestVersion) void loadUpdateNotes(state.update.latestVersion);
  showModal(updateModal());
}

/** 下载中只改进度条和那行字，不重开弹窗（重开会闪、也会丢掉滚动位置） */
function refreshUpdateProgressDom() {
  const box = document.querySelector("#update-progress-box");
  if (!box) return;
  const progress = state.updateProgress || { received: 0, total: 0, source: "" };
  box.classList.remove("is-hidden");
  const bar = box.querySelector("progress");
  if (bar) {
    bar.value = progress.received || 0;
    if (progress.total) bar.max = progress.total;
  }
  const label = box.querySelector(".update-progress-label");
  if (label) label.textContent = `${updateProgressPercent()}% · 正在从 ${progress.source || "…"} 下载`;
}

async function startUpdateDownload() {
  const info = state.update;
  if (!info?.hasUpdate || state.updateDownloading) return;
  if (!info.asset) {
    toast("这次发布没有可自动下载的安装包，请点「打开发布页」手动下载", "error");
    return;
  }
  state.updateDownloading = true;
  state.updateProgress = { received: 0, total: info.asset.size || 0, source: "" };
  const button = document.querySelector('[data-action="start-update"]');
  if (button) {
    button.disabled = true;
    button.textContent = "正在下载…";
  }
  refreshUpdateProgressDom();
  let path;
  try {
    path = await invoke("download_update", {
      version: info.latestVersion,
      assetName: info.asset.name,
      urls: info.asset.urls,
    });
  } catch (error) {
    state.updateDownloading = false;
    state.updateProgress = null;
    if (button) {
      button.disabled = false;
      button.textContent = "立即更新";
    }
    document.querySelector("#update-progress-box")?.classList.add("is-hidden");
    toast(String(error), "error");
    return;
  }
  toast("下载完成，正在重启到新版本…", "success");
  // 等一下再重启：让这条提示露个面，也避开刚写完文件的那一下
  await new Promise((resolve) => window.setTimeout(resolve, 900));
  try {
    await invoke("apply_update", { path });
  } catch (error) {
    state.updateDownloading = false;
    toast(`启动新版本失败：${String(error)}`, "error");
    return;
  }
  state.updateDownloading = false;
  state.updateProgress = null;
}

/** 更新完启动时会发现升级残留（`.new`/`.part`）和老版本的 exe，清掉并告诉用户一声 */
async function cleanupOldPortableBuilds() {
  try {
    const result = await invoke("cleanup_old_portable_builds");
    if (result?.removed?.length) {
      toast(`已清理升级残留：${result.removed.join("、")}`, "success");
    }
    // 还是老的带版本号命名（v1.3.53 及以前）：桌面快捷方式下次更新还会断，提醒一次重钉
    if (result?.layout === "versioned" && !hasNoticedLayoutChange()) {
      markLayoutChangeNoticed();
      toast("这一版起程序改用固定文件名，建议在「设置 → 维护与数据」里点「创建桌面快捷方式」重钉一次，之后升级不会再失效", "info", 8000);
    }
    // 固定名之后，同目录里可能还留着已切过来的带版本号旧程序。**故意不自动删**：
    // 桌面快捷方式可能还指着它。等用户确认新快捷方式能用，自己删掉就行，这里只提一次。
    if (result?.legacyExe?.length && !hasNoticedLegacyExe()) {
      markLegacyExeNoticed();
      toast(`同目录还留着旧版程序 ${result.legacyExe.join("、")}，新的快捷方式能正常打开后可以自己删掉`, "info", 8000);
    }
  } catch (error) {
    // 清理失败不影响使用，静默就好
    console.log("清理升级残留失败:", error);
  }
}

/** 固定文件名这个变化只提示一次，别每次启动都弹 */
const UPDATE_LAYOUT_NOTICE_KEY = "collection-library.update-layout-notice";
/** 「还留着旧版 exe」也只提示一次 */
const LEGACY_EXE_NOTICE_KEY = "collection-library.legacy-exe-notice";

function hasNoticedLayoutChange() {
  try { return localStorage.getItem(UPDATE_LAYOUT_NOTICE_KEY) === "1"; } catch { return true; }
}

function markLayoutChangeNoticed() {
  try { localStorage.setItem(UPDATE_LAYOUT_NOTICE_KEY, "1"); } catch { /* 存不了就每次都提示，无所谓 */ }
}

function hasNoticedLegacyExe() {
  try { return localStorage.getItem(LEGACY_EXE_NOTICE_KEY) === "1"; } catch { return true; }
}

function markLegacyExeNoticed() {
  try { localStorage.setItem(LEGACY_EXE_NOTICE_KEY, "1"); } catch { /* 同上 */ }
}

/** 桌面快捷方式：固定文件名之后，这条 .lnk 指向的文件永远在原地 */
async function createDesktopShortcut() {
  try {
    const path = await invoke("create_desktop_shortcut");
    toast(`桌面快捷方式已创建：${path}`, "success");
  } catch (error) {
    toast(`创建快捷方式失败：${String(error)}`, "error");
  }
}

/** 启动时的自动检查：设置里关掉了就完全不发请求 */
async function autoCheckUpdateOnStartup() {
  try {
    const settings = state.settings || {};
    if (settings.autoCheckUpdate === false) return;
    await checkForUpdate({ silent: true });
  } catch (error) {
    console.log("自动检查更新失败:", error);
  }
}

/* ---------------------------------------------------------------------------
 * 全局快捷键 + 键盘导航（v1.2.12）
 *
 * 库里一千多篇，鼠标点到底太累。这里给一套只剩键盘也能转的路径：
 * 方向键在卡片网格里走、回车开详情、空格标已读。
 *
 * 三条底线，改这块之前先看一眼：
 *  1. **输入框里一律不抢键**（`isTypingTarget`）。空格和方向键在输入框里是打字的，
 *     抢掉就没法正常输入。
 *  2. **弹窗开着时不穿透**。除了 Esc，别的键不能越过弹窗去操作底下的列表 ——
 *     否则在详情里改笔记，手一抖空格就把列表里某篇标成已读了。
 *  3. 走的是已有的 `data-action` 按钮 / 已有函数，**不另写一套业务逻辑**。
 *     页面切换直接 `.click()` 侧栏按钮，全选直接点批量条上那个按钮。
 * ------------------------------------------------------------------------- */

/**
 * 快捷键说明表。**只有这一份** —— 按下 `?` 弹出来的说明就是照它画的，
 * 加一条快捷键往这儿补一行，说明里自动就有了，不会两边对不上。
 */
const SHORTCUTS = [
  { keys: "Ctrl + 1 ~ 6", text: "切到第 1~6 个导航页（作者库 / 所有作品 / 收藏 / 历史 / 待补 / 筛选模板）", scope: "全局" },
  { keys: "Ctrl + K", text: "跳到当前页的搜索框", scope: "全局" },
  { keys: "?", text: "显示这份快捷键说明", scope: "全局" },
  { keys: "Esc", text: "关掉最上面的弹窗；没弹窗时退出批量操作并清空选择", scope: "全局" },
  { keys: "↑ ↓ ← →", text: "在作品卡之间移动键盘焦点", scope: "列表页" },
  { keys: "Home / End", text: "跳到第一张 / 最后一张作品卡", scope: "列表页" },
  { keys: "Enter", text: "打开焦点作品的详情", scope: "列表页" },
  { keys: "空格", text: "把焦点作品切换成已读 / 未读（连着按可以一篇篇标下去）", scope: "列表页" },
  { keys: "B", text: "进入 / 退出批量操作", scope: "列表页" },
  { keys: "Ctrl + A", text: "批量操作下全选本页", scope: "批量模式" },
];

/** 侧栏那六个导航页对应的 data-action，顺序就是 Ctrl+1~6 的顺序（v1.3.14 起没有正文搜索页了） */
const NAV_SHORTCUT_ACTIONS = [
  "go-home",
  "go-all-works",
  "go-collections",
  "go-history",
  "go-missing-full",
  "go-filter-views",
];

/** 焦点在输入框里时不能抢键 —— 打字的空格、方向键都得留给输入框自己 */
function isTypingTarget(node) {
  if (!node || !node.tagName) return false;
  const tag = node.tagName.toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") return true;
  return Boolean(node.isContentEditable);
}

/**
 * 当前页面网格里的作品卡，按 DOM 顺序（就是屏幕上从左到右、从上到下的顺序）。
 * 收藏夹 / 历史 / 系列 / 待补 用的是同一个 `.works-grid` + `.work-card`，
 * 所以这一个选择器把六个列表页全盖住了。
 */
function visibleWorkCards() {
  return Array.from(document.querySelectorAll(".works-grid .work-card"));
}

function focusedWorkCard() {
  const active = document.activeElement;
  return active && active.closest ? active.closest(".work-card") : null;
}

/** 网格一行几张卡：数第一行有多少张的 `offsetTop` 跟第一张一样 */
function gridColumnCount(cards) {
  if (cards.length < 2) return 1;
  const firstTop = cards[0].offsetTop;
  let count = 0;
  for (const card of cards) {
    if (card.offsetTop !== firstTop) break;
    count += 1;
  }
  return Math.max(1, count);
}

/**
 * 把焦点放到某张卡上。
 * `preventScroll` 是关键：不关掉的话浏览器会先把卡片滚进视野中间，
 * 我再 `scrollIntoView({block:"nearest"})` 就白滚了 —— 表现为「按一下方向键，画面猛跳一下」。
 */
function focusWorkCard(card, scroll = true) {
  if (!card) return;
  card.focus({ preventScroll: true });
  if (scroll) card.scrollIntoView({ block: "nearest" });
}

function moveCardFocus(cards, step) {
  const current = focusedWorkCard();
  const index = current ? cards.indexOf(current) : -1;
  if (index < 0) {
    focusWorkCard(cards[step > 0 ? 0 : cards.length - 1]);
    return;
  }
  const next = index + step;
  if (next < 0 || next >= cards.length) return; // 到头就停住，别绕回另一头让人迷路
  focusWorkCard(cards[next]);
}

/**
 * 空格标已读。标完 `toggleWorkRead` 会重画整个列表，焦点跟着 DOM 一起没了 ——
 * 所以记下当前是第几张，画完再放回去。不这么做就只能标一篇，第二下空格没反应。
 */
async function keyboardToggleRead(card) {
  const index = visibleWorkCards().indexOf(card);
  await toggleWorkRead(Number(card.dataset.workId));
  const after = visibleWorkCards();
  const next = after[index] || after[after.length - 1];
  if (next) focusWorkCard(next, false);
}

function shortcutHelpBody() {
  const row = ({ keys, text, scope }) => `<div class="shortcut-row"><kbd>${escapeHtml(keys)}</kbd><div><p>${escapeHtml(text)}</p><small>${escapeHtml(scope)}</small></div></div>`;
  return `<p class="shortcut-note">在搜索框、文本框里打字时这些键都不会被抢走，放心输入。</p>
    <div class="shortcut-list">${SHORTCUTS.map(row).join("")}</div>`;
}

function showShortcutHelp() {
  showModal(modal(
    "键盘快捷键",
    shortcutHelpBody(),
    `<button class="quiet-button" data-action="close-modal">知道了</button>`,
    "is-roomy",
  ));
}

function handleGlobalShortcuts(event) {
  const key = event.key;

  // Esc 排在最前，而且不看焦点在哪 —— 关弹窗、退批量在输入框里按也得管用
  if (key === "Escape") {
    if (document.querySelector(".modal-layer")) { event.preventDefault(); closeModal(); return; }
    if (state.bulkMode) { event.preventDefault(); toggleBulkMode(); toast("已退出批量操作"); return; }
    return;
  }

  // 导航页切换：Ctrl+数字。webview 里没有标签页，不会跟浏览器抢这一组键
  if ((event.ctrlKey || event.metaKey) && !event.altKey && /^[1-6]$/.test(key)) {
    const nav = document.querySelector(`.rail-button[data-action="${NAV_SHORTCUT_ACTIONS[Number(key) - 1]}"]`);
    if (nav) { event.preventDefault(); nav.click(); }
    return;
  }

  // Ctrl+K：跳到本页搜索框。取页面里第一个 search 输入框，新加的页面自动就能用
  if ((event.ctrlKey || event.metaKey) && !event.altKey && key.toLowerCase() === "k") {
    const input = app.querySelector('input[type="search"]');
    if (input) { event.preventDefault(); input.focus(); input.select(); }
    return;
  }

  // Ctrl+A：只认批量条上那个「全选本页」按钮。点它而不是自己算 ——
  // 收藏夹页和作者页的「本页」定义不一样，自己算迟早对不上
  if ((event.ctrlKey || event.metaKey) && !event.altKey && key.toLowerCase() === "a" && !isTypingTarget(event.target)) {
    const button = document.querySelector('[data-action="select-all"], [data-action="missing-select-all"]');
    if (button && !button.disabled) { event.preventDefault(); button.click(); }
    return;
  }

  // 下面这些都要求「没按修饰键」。Ctrl+R 之类的是刷新/系统键，别碰
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  if (isTypingTarget(event.target)) return;
  // 弹窗开着就只留 Esc 那条路，别的键不许穿透到底下的列表（详见本节开头的第 2 条）
  if (document.querySelector(".modal-layer")) return;

  if (key === "?") { event.preventDefault(); showShortcutHelp(); return; }

  const cards = visibleWorkCards();
  if (!cards.length) return;

  if (key === "ArrowRight" || key === "ArrowLeft" || key === "ArrowDown" || key === "ArrowUp") {
    event.preventDefault();
    const columns = gridColumnCount(cards);
    const step = key === "ArrowRight" ? 1 : key === "ArrowLeft" ? -1 : key === "ArrowDown" ? columns : -columns;
    moveCardFocus(cards, step);
    return;
  }
  if (key === "Home" || key === "End") {
    event.preventDefault();
    focusWorkCard(key === "Home" ? cards[0] : cards[cards.length - 1]);
    return;
  }
  if (key === "Enter") {
    const card = focusedWorkCard();
    if (!card) return;
    event.preventDefault();
    openWorkDetail(Number(card.dataset.workId));
    return;
  }
  if (key === " ") {
    const card = focusedWorkCard();
    if (!card) return;
    event.preventDefault();
    keyboardToggleRead(card);
    return;
  }
  if (key === "b" || key === "B") {
    // 「批量操作」按钮不在这一页就别开 —— 开了也只会给 body 挂个 is-bulk，看着像坏了
    const toggle = document.querySelector('[data-action="bulk-mode"]');
    if (!toggle) return;
    event.preventDefault();
    toggleBulkMode();
    toast(state.bulkMode ? "已进入批量操作" : "已退出批量操作");
  }
}

/* ---------------------------------------------------------------------------
 * 视图状态记忆（v1.2.12）
 *
 * 把「上次停在哪个页面、那页的搜索词/筛选/排序、滚到哪儿」记在 localStorage，
 * 下次打开接着看。一千多篇的库，每次启动都从作者库第一屏重新点一遍很烦。
 *
 * 几条规矩：
 *  - **只记界面状态，不碰 settings.json**。那是用户配置，有自己的保存时机和面板；
 *    这里丢了最多是回到默认页，不影响任何功能，所以放 localStorage 更合适。
 *  - **存的地方只有 `render()` 一处**（防抖）。筛选、排序、搜索、切页最后都会走
 *    一次 `render()`，把保存挂在这儿，加新筛选项时不用再去追那十几处 data-action。
 *  - 滚动位置实时收在 `scrollTops` 里按页面分桶。不能等切页之后再读 —— 那时 DOM
 *    已经换掉、scrollTop 归零了，读到的是新页面的 0。
 *  - **启动还原失败一律退回作者库**：记忆丢了是小事，打不开软件是大事。
 * ------------------------------------------------------------------------- */

const VIEW_STATE_KEY = "collection-library:view-state";
/** 超过这个天数的记忆不再还原 —— 一个月前的界面位置，多半也不是你现在想看的了 */
const VIEW_STATE_MAX_AGE_DAYS = 30;
/** localStorage 写入的防抖间隔：滚动时一帧一写太浪费，停下来再写 */
const VIEW_STATE_SAVE_DELAY = 250;

/**
 * 界面状态里 `FILTER_VIEW_FIELDS` 没盖住的那些字段。
 *
 * 它和筛选模板那份是**两件事**，别合并：筛选模板存的是「一套可以反复套用的条件」，
 * 这里存的是「我刚才界面长什么样」。所以作者库那个「仅看收藏」开关、各页的搜索词、
 * 收藏夹自己的排序都在这儿，而它们不该被塞进筛选模板。
 */
const VIEW_STATE_EXTRA_FIELDS = [
  ["authorQuery", ""],
  ["workQuery", ""],
  ["collectionQuery", ""],
  ["historyQuery", ""],
  ["textSearchQuery", ""],
  ["authorFavoritesOnly", false],
  ["serialLatestOnly", false],
  ["showCharacterNames", false],
  ["collectionSort", "added_desc"],
  ["allWorksSort", "added_desc"],
  ["missingFullFilter", "todo"],
  ["filterPanelOpen", false],
  ["allWorksShown", ALL_WORKS_PAGE],
  ["worksShown", ALL_WORKS_PAGE],
  ["collectionWorksShown", ALL_WORKS_PAGE],
  ["pixivBookmarksQuery", ""],
  ["pixivBookmarksFilter", "all"],
];

/**
 * 这些字段**不进「界面记忆」**（v1.2.32）：它们属于「某一次筛选」，用户要求离开页面就复位。
 * 存下来就会出现「关掉软件再打开、一进作者库还亮着仅看带图版」——那正是要修的那个表现。
 * ⚠️ `sort` / `collectionSort` / `showCharacterNames` **不在此列**，那是偏好不是筛选；
 * `authorQuery`（作者库搜索框）也不在 —— 它是作者库首页上的，不属于作品列表页。
 */
const VIEW_STATE_VOLATILE_FIELDS = new Set([
  "workQuery", "allWorksQuery", "collectionQuery",
  "authorFavoritesOnly", "allWorksFavoritesOnly",
  "imagesFilter", "status", "readFilter",
  "ratingFilter", "wordsFilter", "imageCountFilter", "collectionFilter",
  "serialLatestOnly", "filterPanelOpen",
]);

/** 界面状态的全部字段：筛选模板那套 + 上面补的那几个，两边只在这里汇合一次 */
function viewStateFields() {
  return [...FILTER_VIEW_FIELDS, ...VIEW_STATE_EXTRA_FIELDS];
}

/** 从 localStorage 读回来的值一律过一遍类型 —— 手改过或有旧版本残留时别把 state 污染成字符串 */
function coerceViewStateValue(value, fallback) {
  if (typeof fallback === "number") {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
  }
  if (typeof fallback === "boolean") return Boolean(value);
  return value === undefined || value === null ? fallback : String(value);
}

/** 当前界面所在的「页面」桶：同一个 homeView 下，不同作者/收藏夹各有各的滚动位置 */
function viewStateBucket() {
  if (state.activeAuthor && state.seriesView) return `series:${state.seriesView.id ?? 0}`;
  if (state.activeAuthor) return `author:${state.activeAuthor.id}`;
  if (state.activeCollection) return `collection:${state.activeCollection.id}`;
  if (state.homeView === "missingFull" && state.missingFullAuthorId) return `missing:${state.missingFullAuthorId}`;
  return state.homeView;
}

function currentScrollTop() {
  const scroller = libraryScroller();
  return Math.max(0, Math.round(scroller.scrollTop || 0));
}

/** 各页面的滚动位置，模块级实时更新（切页前的那一次必须已经记下来，见本节开头第 3 条） */
const scrollTops = {};
/**
 * 上一次 `render()` 画的是哪个桶。只用来判断这次是「换页」还是「同一页刷新」：
 * 换页要把视口带回顶部（见 `render()` 末尾），同一页刷不动它。
 */
let renderedBucket = null;
let viewStateTimer = 0;

function readViewState() {
  try {
    const raw = window.localStorage.getItem(VIEW_STATE_KEY);
    if (!raw) return null;
    const value = JSON.parse(raw);
    return value && typeof value === "object" ? value : null;
  } catch {
    // 存的内容坏了就当没有，别让它拦住启动
    return null;
  }
}

function saveViewState() {
  try {
    const fields = {};
    viewStateFields().forEach(([key, fallback]) => {
      // 筛选类字段不记忆：它们离开页面就复位，存下来只会让下次进来还亮着（v1.2.32）
      if (VIEW_STATE_VOLATILE_FIELDS.has(key)) return;
      fields[key] = state[key] === undefined ? fallback : state[key];
    });
    // 顺手记一下「左上角那张卡是谁」—— 滚动监听里不取（卡片好几百张，每次滚动都遍历太亏），
    // 这里是防抖后的落盘点，取一次就够（v1.2.45）
    const bucket = viewStateBucket();
    const anchor = topVisibleCardAnchor();
    if (anchor) scrollAnchors[bucket] = anchor;
    window.localStorage.setItem(VIEW_STATE_KEY, JSON.stringify({
      version: 1,
      savedAt: Date.now(),
      homeView: state.homeView,
      activeAuthorId: state.activeAuthor?.id ?? null,
      activeCollectionId: state.activeCollection?.id ?? null,
      missingFullAuthorId: state.missingFullAuthorId ?? null,
      authorReturnTo: state.authorReturnTo === "allWorks" ? "allWorks" : null,
      fields,
      scrollTops,
      scrollAnchors,
    }));
  } catch (error) {
    // 隐私模式 / 配额满了都可能写不进去。这只是界面记忆，安静跳过就好
    console.debug("视图状态没记住:", error);
  }
}

function scheduleViewStateSave() {
  window.clearTimeout(viewStateTimer);
  viewStateTimer = window.setTimeout(saveViewState, VIEW_STATE_SAVE_DELAY);
}

/**
 * 滚动时先更新 `scrollTops`，再排队落盘。
 * 分两步的原因：落盘有防抖，而切页是同步发生的 —— 等防抖到点时页面已经换了，
 * 那时再读 scrollTop 读到的是新页的 0，上一页的位置就永远存不进去。
 */
function trackScrollPosition() {
  const bucket = viewStateBucket();
  scrollTops[bucket] = currentScrollTop();
  // 锚点也要**边滚边记**（用 rAF 节流，一帧最多算一次）：只在防抖落盘那一步取的话，
  // 「滚到底、马上关软件」那一下还没到防抖时间，存下来的就还是上一次的位置（v1.2.47）
  if (!anchorFrame) {
    anchorFrame = window.requestAnimationFrame(() => {
      anchorFrame = 0;
      const anchor = topVisibleCardAnchor();
      if (anchor) scrollAnchors[bucket] = anchor;
    });
  }
  scheduleViewStateSave();
}

/**
 * 把视口移到指定位置。等两帧再滚 —— 刚 `innerHTML` 完，瀑布流那些卡片还没完成布局，
 * 直接设 scrollTop 会被后面撑开的高度顶回去。
 *
 * **`0` 也得真的执行**：`render()` 靠它把换页后的视口带回顶部。早先这里守着一条
 * `if (!value) return`（本意是「没必要滚就别滚」），结果让「回到顶部」变成空操作 ——
 * 页面换了、`scrollTop` 却还留着上一页的值，新列表够长时浏览器不会夹它，
 * 于是一点进作品库就停在半空（v1.2.19 修的）。
 */
let scrollRestoreFrame = 0;
/**
 * 滚动锚点（v1.2.45）：记的是**「左上角那张卡是谁」**，不是像素位置。
 *
 * 为什么换：作品列表是分批渲染的（「所有作品」一次只画 `allWorksShown` 张），
 * 上次滚到第 200 张、退出重进只画了前 60 张 ⇒ 页面根本没那么高，浏览器会把
 * `scrollTop` **夹回去**，落点就跑到别处了。记卡片 id 就没这个问题 ——
 * 恢复时先把那张卡所在的批次扩出来，再滚到它身上。
 */
const scrollAnchors = {};

/** 边滚边记锚点的 rAF 句柄（见 trackScrollPosition） */
let anchorFrame = 0;

/** 当前视口里**最靠上且还没滚过去**的那张卡（作品卡或作者卡）；没有就返回 null */
function topVisibleCardAnchor() {
  const cards = document.querySelectorAll(".work-card[data-work-id], .author-card[data-author-id]");
  let best = null;
  for (const card of cards) {
    const rect = card.getBoundingClientRect();
    if (rect.bottom <= 0) continue;
    if (!best || rect.top < best.top) best = { top: rect.top, card };
  }
  if (!best) return null;
  const workId = Number(best.card.dataset.workId || 0);
  if (workId) return { kind: "work", id: workId };
  const authorId = Number(best.card.dataset.authorId || 0);
  return authorId ? { kind: "author", id: authorId } : null;
}

/**
 * 恢复锚点之前：分批渲染的列表要先把锚点那张卡**所在的批次**扩出来，
 * 否则它压根不在 DOM 里、也就滚不过去。
 */
function expandShownForAnchor(bucket) {
  const anchor = scrollAnchors[bucket];
  if (!anchor || anchor.kind !== "work") return;
  // 分批的列表有三页（v1.3.34）：所有作品 / 作者作品库 / 收藏夹。
  // 锚点可能落在很后面，得先把那一批扩出来，否则卡片压根不在 DOM 里、滚不过去。
  let list = null;
  let pager = "";
  if (state.activeAuthor) { list = state.works; pager = "works"; }
  else if (state.homeView === "allWorks") { list = state.allWorks; pager = "allWorks"; }
  else if (state.homeView === "collections" && state.activeCollection) { list = state.collectionWorks; pager = "collectionWorks"; }
  if (!list || !pager) return;
  const index = list.findIndex((work) => Number(work.id) === anchor.id);
  if (index < 0) return;
  const need = Math.ceil((index + 1) / ALL_WORKS_PAGE) * ALL_WORKS_PAGE;
  const key = LIST_PAGERS[pager].key;
  if ((Number(state[key]) || 0) < need) state[key] = need;
}

/** 把视口滚到锚点那张卡上；找不到（被删 / 被筛掉）就退回老的「按像素」恢复 */
function restoreCardAnchor(bucket) {
  const anchor = scrollAnchors[bucket];
  const fallback = scrollTops[bucket] || 0;
  // 上次本来就在最顶部（或几乎贴着顶）⇒ 直接回 0，**别拿第一张卡当锚**
  // 否则等于凭空往下滚一屏，顶栏又被顶出视野（v1.2.73 用户要求）
  if (fallback <= 40) { restoreScrollTop(0); return; }
  if (!anchor) { restoreScrollTop(fallback); return; }
  const selector = anchor.kind === "work"
    ? `.work-card[data-work-id="${anchor.id}"]`
    : `.author-card[data-author-id="${anchor.id}"]`;
  const card = document.querySelector(selector);
  if (!card) { restoreScrollTop(fallback); return; }
  // 留出**顶栏高度**的余量（v1.2.72 修）：原来只留 8px，等于把这张卡顶到窗口最上沿，
  // 卡上面的操作栏（返回、搜索、筛选、批量…）全被滚出视野 —— 用户每次进页面都看不到它们。
  const header = document.querySelector(".work-topbar") || document.querySelector(".topbar");
  const gap = header ? Math.max(8, Math.round(header.getBoundingClientRect().height) + 12) : 8;
  restoreScrollTop(Math.max(0, card.getBoundingClientRect().top + currentScrollTop() - gap));
}

function restoreScrollTop(top) {
  const value = Math.max(0, Number(top) || 0);
  const scroller = libraryScroller();
  // 连着两次调用只认最后一次：先排的那次后到，位置会闪一下
  if (scrollRestoreFrame) window.cancelAnimationFrame(scrollRestoreFrame);
  scrollRestoreFrame = window.requestAnimationFrame(() => {
    scrollRestoreFrame = window.requestAnimationFrame(() => {
      scrollRestoreFrame = 0;
      scroller.scrollTop = value;
    });
  });
}

/**
 * 启动时接着上次那页看。返回 true 表示它已经画完了，调用方不用再 `render()` 一次。
 * 任何一步抛错都由调用方兜住退回作者库，这里只管尽力还原。
 */
async function restoreViewState() {
  const saved = readViewState();
  if (!saved) return false;
  const age = Date.now() - Number(saved.savedAt || 0);
  if (!Number.isFinite(age) || age > VIEW_STATE_MAX_AGE_DAYS * 24 * 60 * 60 * 1000) return false;

  const fields = saved.fields && typeof saved.fields === "object" ? saved.fields : {};
  viewStateFields().forEach(([key, fallback]) => {
    // 筛选类字段压根没存过，这里也跳过 —— 免得老版本存下的残留又被读回来（v1.2.32）
    if (VIEW_STATE_VOLATILE_FIELDS.has(key)) return;
    if (fields[key] !== undefined) state[key] = coerceViewStateValue(fields[key], fallback);
  });
  Object.assign(scrollTops, saved.scrollTops && typeof saved.scrollTops === "object" ? saved.scrollTops : {});
  Object.assign(scrollAnchors, saved.scrollAnchors && typeof saved.scrollAnchors === "object" ? saved.scrollAnchors : {});
  state.authorReturnTo = saved.authorReturnTo === "allWorks" ? "allWorks" : null;
  // 瀑布流深度跟着回到离开时那样，否则滚动位置落在一片空白上（v1.3.34 起三页都分批）
  ["allWorksShown", "worksShown", "collectionWorksShown"].forEach((key) => {
    if (!(Number(state[key]) >= ALL_WORKS_PAGE)) state[key] = ALL_WORKS_PAGE;
  });

  // 先把页面回到最朴素的作者库，下面按记下来的页面逐条还原
  state.homeView = "authors";
  state.activeAuthor = null;
  state.activeCollection = null;
  state.missingFullAuthorId = null;
  state.seriesView = null;
  state.seriesItems = [];

  const view = String(saved.homeView || "authors");
  if (view === "allWorks") {
    state.homeView = "allWorks";
    await refreshAllWorks();
  } else if (view === "collections") {
    state.homeView = "collections";
    await refreshCollections();
    const id = Number(saved.activeCollectionId || 0);
    const collection = id ? state.collections.find((item) => Number(item.id) === id) : null;
    if (collection) {
      state.activeCollection = collection;
      await refreshCollectionWorks();
    }
  } else if (view === "history") {
    state.homeView = "history";
    await refreshHistory();
  } else if (view === "watchLater") {
    state.homeView = "watchLater";
    await refreshWatchLater();
  } else if (view === "missingFull") {
    state.homeView = "missingFull";
    state.missingFullAuthorId = Number(saved.missingFullAuthorId || 0) || null;
    await refreshMissingFull();
  } else if (view === "filterViews") {
    state.homeView = "filterViews";
    await refreshAllWorks();
    if (!state.collections.length) await refreshCollections();
    await refreshFilterViews();
  } else if (view === "textSearch") {
    // v1.3.14：独立正文搜索页已取消 —— 上次停在那儿就落到「所有作品」
    state.homeView = "allWorks";
    await refreshAllWorks();
  } else if (view === "help") {
    state.homeView = "help";
  } else {
    // 作者作品库：作者得从刚拉回来的列表里找对象，光有 id 不够（卡片要用到 workCount 那些）
    const id = Number(saved.activeAuthorId || 0);
    const author = id ? state.authors.find((item) => Number(item.id) === id) : null;
    if (author) {
      state.activeAuthor = author;
      await refreshWorks();
    }
  }
  // 启动首屏不算「换页」：先把桶登记上，免得下面那次 render() 按换页把视口带回顶部，
  // 白白冲掉刚恢复好的位置
  const bucket = viewStateBucket();
  renderedBucket = bucket;
  // 分批渲染的列表：锚点那张卡可能还没被画出来，先把它的批次扩出来（v1.2.45）
  expandShownForAnchor(bucket);
  render();
  restoreCardAnchor(bucket);
  return true;
}

/** 装快捷键与视图记忆的两组监听。放在 bootstrap 最前面 —— 拉数据失败也不该连键都用不了 */
function installGlobalShortcuts() {
  document.addEventListener("keydown", handleGlobalShortcuts);
  window.addEventListener("scroll", trackScrollPosition, { passive: true });
  // 关窗那一下可能还压在防抖里，抢在进程退出前写掉
  window.addEventListener("beforeunload", saveViewState);
  // 手机上切后台/被系统冻结时不发 beforeunload，补一个可见性变化
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") saveViewState();
  });
}

async function bootstrap() {
  installGlobalShortcuts();
  try {
    await refreshAuthors();
    // 卡片上的书签按钮要按「这篇在不在清单里」翻面，而卡片遍布七八个列表页 ——
    // 启动时只拉一份 id 集合，别每页都拉一遍完整条目
    state.watchLaterIds = new Set(await invoke("list_watch_later_ids"));
    await loadSearchSites();
    // 同义词（v1.3.39）：启动读一次，工具栏按钮上的组数和开关状态先对上
    await refreshSynonyms();
    // 筛选模板（v1.3.70）：筛选面板里的「已存模板」和模板页读的是同一份 state.filterViews。
    // 以前只有进模板页才拉，首屏停在列表页时这份是空的 —— 必须先打开模板页再回来才出现。
    // 启动时就预读；失败只记日志、不拦启动，进模板页时照旧会重新拉。
    try {
      await refreshFilterViews();
    } catch (error) {
      console.log("筛选模板预读跳过:", error);
    }
    // 封面角色名匹配用的索引：一次拉全，别每张卡片单独去查
    await loadCharacterIndex();
    // 接着上次那页看；还原不了（或压根没记过）就照老样子落在作者库
    let restored = false;
    try {
      restored = await restoreViewState();
    } catch (error) {
      console.log("视图状态还原失败，回作者库:", error);
      state.homeView = "authors";
      state.activeAuthor = null;
    }
    applyCharacterNameDisplay();
    if (!restored) render();

    // 启动时检查Pixiv Cookie有效性
    checkPixivCookieOnStartup();

    // 详情里的「拖动到此绑定完整版」（v1.2.42）：窗口级监听，装一次就够
    installDropToBind();

    // 绑定完整版之后的自动压缩（v1.3.50）：后端在后台压，这里把它的进度显示出来
    installAutoEpubCompressWatch();

    // 更新下载进度（下载中才有事件）
    try {
      await listen("update-download-progress", (event) => {
        state.updateProgress = event.payload || null;
        refreshUpdateProgressDom();
      });
    } catch (error) {
      // 浏览器预览环境没有事件通道，静默跳过
      console.log("更新事件通道不可用:", error);
    }

    // 每天第一次启动时自动备份数据库（v1.2.7）。
    // 失败**不能拦住启动** —— 备份只是保险，不该因为盘满/权限问题就打不开软件。
    try {
      const entry = await invoke("auto_backup_if_due");
      if (entry) toast(`已自动备份数据库（${humanSize(entry.size)}）`, "success");
    } catch (error) {
      console.log("自动备份跳过:", error);
    }

    // 字数后台补算（v1.2.8）：不 await、失败吞掉，界面该干嘛干嘛。
    // 全库要读 98 MB 正文，几千毫秒起步，绝不能挡在启动流程里。
    fillWordCountsInBackground();

    // Pixiv 收藏（v1.2.27）：每次打开软件自动更新一次（用户要求）。同样不 await。
    // 进度监听要**先**挂上 —— 更新在 3 秒后才起跑，那时必须已经能收到进度事件。
    listenPixivBookmarkProgress();
    refreshPixivBookmarksOnStartup();
    // 作者库那张「散篇」卡的两个数。纯本地查询，很便宜，不用等。
    refreshStray();

    // 上一次更新可能留下 `.new` / `.part` 残留，扫一遍清掉；程序文件名固定后不再删旧 exe。
    // 等两秒再扫：新版是被旧版拉起来的，旧进程可能还没退干净，那时删不掉。
    window.setTimeout(() => { cleanupOldPortableBuilds(); }, 2000);
    // 有没有新版本：设置里关掉了就完全不发请求
    autoCheckUpdateOnStartup();
  } catch (error) {
    app.innerHTML = `<div class="fatal-error"><h1>无法初始化资料库</h1><p>${escapeHtml(String(error))}</p></div>`;
  }
}

/** 失效提醒按天记一次，而不是「看过就永远不再提」——换了一份 Cookie 又坏掉时，旧的写法再也不会提醒 */
const PIXIV_COOKIE_WARNING_DAY_KEY = "pixiv_cookie_warning_day";

/**
 * 启动自检 Cookie。v1.2.15 起后端回的是结构体而不是 bool，这里按 `status` 分情况处理。
 *
 * 只在**确认失效**（invalid）时提示：没填过 Cookie 的新用户不弹 —— 那是「还没设置」，
 * 不是「坏了」，一进软件就被拦一下很烦。
 */
async function checkPixivCookieOnStartup() {
  try {
    const probe = await invoke("check_pixiv_cookie", { cookie: null });
    if (probe?.status !== "invalid") return;
    const today = new Date().toISOString().slice(0, 10);
    if (window.localStorage.getItem(PIXIV_COOKIE_WARNING_DAY_KEY) === today) return;
    window.localStorage.setItem(PIXIV_COOKIE_WARNING_DAY_KEY, today);
    showCookieWarning(probe.message);
  } catch (error) {
    // 探测本身失败（数据库没就绪、或者后端还没编进来）不该拦住启动
    console.log("Cookie 自检失败:", error);
  }
}

function showCookieWarning(message) {
  showModal(modal("Pixiv Cookie 已失效",
    `<div class="cookie-warning">
      <p>${escapeHtml(message || "您的 Pixiv Cookie 可能已失效或未设置。")}</p>
      <p>Cookie 失效会导致：</p>
      <ul>
        <li>无法同步敏感作品</li>
        <li>无法获取完整的作品列表</li>
        <li>同步功能可能失败</li>
      </ul>
      <p>建议您在设置里更新 Cookie，再点一下「测试 Cookie」确认。</p>
    </div>`,
    `<button class="quiet-button" data-action="close-cookie-warning">稍后提醒</button>
     <button class="primary-button" data-action="go-to-settings">前往设置</button>`
  ));

  // 手动绑定按钮事件（因为弹窗是在bindEvents之后创建的）
  document.querySelector('[data-action="close-cookie-warning"]')?.addEventListener("click", () => closeModal());
  document.querySelector('[data-action="go-to-settings"]')?.addEventListener("click", async () => {
    closeModal();
    await settingsModal();
  });
}

bootstrap();
