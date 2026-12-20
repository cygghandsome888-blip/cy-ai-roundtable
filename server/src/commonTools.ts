// 常用只读工具的纯逻辑层：calculator（安全表达式求值，绝不
// eval）、unit_convert、date_calc 在本地算；weather /
// exchange_rate / translate 的网络调用在 actions.ts（固定域名
// 白名单），这里只放响应解析与格式化，沙箱可完整验证。
// 全部只读、无副作用；查不到就如实说查不到，不编造数字。

// ---- calculator -----------------------------------------------------
// 递归下降解析：+ - * / % ^（右结合）、括号、一元正负、
// 函数 sqrt/abs/round/floor/ceil/log/ln/exp/sin/cos/tan/asin/
// acos/atan/min/max、常量 pi/e。支持 × ÷ − 全角符号与千分位
// 逗号。三角函数用弧度（结果里注明）。非法表达式抛带人话的错。

type Token =
  | { type: "number"; value: number }
  | { type: "ident"; value: string }
  | { type: "op"; value: string };

function tokenizeExpression(raw: string): Token[] {
  const text = raw
    .replace(/[×✕]/g, "*")
    .replace(/÷/g, "/")
    .replace(/[−–—]/g, "-")
    .replace(/，/g, ",")
    .replace(/π/g, "pi");
  const tokens: Token[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i] ?? "";
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (/[0-9.]/.test(ch)) {
      let j = i;
      let seenDot = false;
      while (j < text.length) {
        const c = text[j] ?? "";
        if (/[0-9]/.test(c)) {
          j += 1;
        } else if (c === "." && !seenDot) {
          seenDot = true;
          j += 1;
        } else if (
          c === "," &&
          !seenDot &&
          /^\d{3}(?!\d)/.test(text.slice(j + 1, j + 5)) &&
          /^\d{1,3}(,\d{3})*$/.test(text.slice(i, j))
        ) {
          // 千分位逗号严格判定：逗号后恰好 3 位数字、前面是
          // 1-3 位首段（或已成组的千分位）。min(1,2) 的参数逗号
          // 后面不是 3 位，不会被误吃成 min(12)。
          j += 1;
        } else {
          break;
        }
      }
      // 科学计数法 1e3 / 1.5e-2（e 后面必须跟数字才算）。
      if (
        (text[j] === "e" || text[j] === "E") &&
        /[0-9]/.test(text[j + 1] ?? "") ||
        ((text[j] === "e" || text[j] === "E") &&
          (text[j + 1] === "+" || text[j + 1] === "-") &&
          /[0-9]/.test(text[j + 2] ?? ""))
      ) {
        j += 1;
        if (text[j] === "+" || text[j] === "-") j += 1;
        while (j < text.length && /[0-9]/.test(text[j] ?? "")) j += 1;
      }
      const value = Number(text.slice(i, j).replace(/,/g, ""));
      if (!Number.isFinite(value)) {
        throw new Error(`数字「${text.slice(i, j)}」看不懂`);
      }
      tokens.push({ type: "number", value });
      i = j;
      continue;
    }
    if (/[a-zA-Z_]/.test(ch)) {
      let j = i;
      while (j < text.length && /[a-zA-Z0-9_]/.test(text[j] ?? "")) j += 1;
      tokens.push({ type: "ident", value: text.slice(i, j).toLowerCase() });
      i = j;
      continue;
    }
    if ("+-*/%^(),".includes(ch)) {
      tokens.push({ type: "op", value: ch });
      i += 1;
      continue;
    }
    throw new Error(`表达式里有不认识的符号「${ch}」`);
  }
  return tokens;
}

const CALC_FUNCTIONS: Record<string, (args: number[]) => number> = {
  sqrt: (a) => Math.sqrt(oneArg("sqrt", a)),
  abs: (a) => Math.abs(oneArg("abs", a)),
  round: (a) => Math.round(oneArg("round", a)),
  floor: (a) => Math.floor(oneArg("floor", a)),
  ceil: (a) => Math.ceil(oneArg("ceil", a)),
  log: (a) => Math.log10(oneArg("log", a)),
  ln: (a) => Math.log(oneArg("ln", a)),
  exp: (a) => Math.exp(oneArg("exp", a)),
  sin: (a) => Math.sin(oneArg("sin", a)),
  cos: (a) => Math.cos(oneArg("cos", a)),
  tan: (a) => Math.tan(oneArg("tan", a)),
  asin: (a) => Math.asin(oneArg("asin", a)),
  acos: (a) => Math.acos(oneArg("acos", a)),
  atan: (a) => Math.atan(oneArg("atan", a)),
  min: (a) => Math.min(...manyArgs("min", a)),
  max: (a) => Math.max(...manyArgs("max", a)),
  pow: (a) => {
    if (a.length !== 2) throw new Error("pow 需要两个参数，如 pow(2, 10)");
    return Math.pow(a[0] ?? NaN, a[1] ?? NaN);
  },
};

function oneArg(name: string, args: number[]): number {
  if (args.length !== 1) throw new Error(`${name} 需要一个参数`);
  return args[0] ?? NaN;
}
function manyArgs(name: string, args: number[]): number[] {
  if (args.length === 0) throw new Error(`${name} 至少需要一个参数`);
  return args;
}

export function evaluateExpression(raw: string): number {
  const tokens = tokenizeExpression(raw);
  if (tokens.length === 0) throw new Error("表达式是空的");
  if (tokens.length > 200) throw new Error("表达式太长了，请拆开算");
  let pos = 0;
  const peek = (): Token | undefined => tokens[pos];
  const isOp = (value: string): boolean => {
    const token = peek();
    return token?.type === "op" && token.value === value;
  };

  function parseExpr(): number {
    let value = parseTerm();
    while (isOp("+") || isOp("-")) {
      const op = (tokens[pos++] as { value: string }).value;
      const rhs = parseTerm();
      value = op === "+" ? value + rhs : value - rhs;
    }
    return value;
  }
  function parseTerm(): number {
    let value = parseFactor();
    while (isOp("*") || isOp("/") || isOp("%")) {
      const op = (tokens[pos++] as { value: string }).value;
      const rhs = parseFactor();
      if ((op === "/" || op === "%") && rhs === 0) {
        throw new Error("除数不能为 0");
      }
      value = op === "*" ? value * rhs : op === "/" ? value / rhs : value % rhs;
    }
    return value;
  }
  function parseFactor(): number {
    // 一元正负号的优先级低于乘方：-2^2 = -(2^2)。
    if (isOp("-")) {
      pos += 1;
      return -parseFactor();
    }
    if (isOp("+")) {
      pos += 1;
      return parseFactor();
    }
    const base = parseAtom();
    if (isOp("^")) {
      pos += 1;
      return Math.pow(base, parseFactor());
    }
    return base;
  }
  function parseAtom(): number {
    const token = peek();
    if (!token) throw new Error("表达式不完整");
    if (token.type === "number") {
      pos += 1;
      return token.value;
    }
    if (token.type === "op" && token.value === "(") {
      pos += 1;
      const value = parseExpr();
      if (!isOp(")")) throw new Error("括号没配对");
      pos += 1;
      return value;
    }
    if (token.type === "ident") {
      pos += 1;
      if (token.value === "pi") return Math.PI;
      if (token.value === "e") return Math.E;
      const fn = CALC_FUNCTIONS[token.value];
      if (!fn) {
        throw new Error(
          `不认识「${token.value}」；可用函数：sqrt/abs/round/floor/ceil/log/ln/exp/sin/cos/tan/min/max/pow，常量 pi/e`,
        );
      }
      if (!isOp("(")) throw new Error(`${token.value} 后面要跟括号，如 ${token.value}(...)`);
      pos += 1;
      const args: number[] = [];
      if (!isOp(")")) {
        args.push(parseExpr());
        while (isOp(",")) {
          pos += 1;
          args.push(parseExpr());
        }
      }
      if (!isOp(")")) throw new Error("括号没配对");
      pos += 1;
      return fn(args);
    }
    throw new Error("表达式格式不对");
  }

  const result = parseExpr();
  if (pos !== tokens.length) {
    throw new Error("表达式后面有多余内容，请检查写法");
  }
  if (Number.isNaN(result)) {
    throw new Error("这个表达式算不出实数结果（如负数开平方、log 负数）");
  }
  if (!Number.isFinite(result)) {
    throw new Error("结果超出可表示范围（太大或太小）");
  }
  return result;
}

export function formatNumber(value: number): string {
  if (Number.isInteger(value) && Math.abs(value) < 1e15) {
    return value.toLocaleString("en-US");
  }
  const rounded = Math.round(value * 1e10) / 1e10;
  return String(rounded);
}

// ---- unit_convert ---------------------------------------------------
// 线性单位用基准系数表；温度单独处理（偏移量）。单位名中英都认。

type UnitDef = { factor: number; label: string };
const UNIT_TABLE: Record<string, Record<string, UnitDef>> = {
  length: {
    mm: { factor: 0.001, label: "毫米" },
    cm: { factor: 0.01, label: "厘米" },
    m: { factor: 1, label: "米" },
    km: { factor: 1000, label: "千米" },
    in: { factor: 0.0254, label: "英寸" },
    ft: { factor: 0.3048, label: "英尺" },
    yd: { factor: 0.9144, label: "码" },
    mi: { factor: 1609.344, label: "英里" },
    nmi: { factor: 1852, label: "海里" },
  },
  mass: {
    mg: { factor: 0.001, label: "毫克" },
    g: { factor: 1, label: "克" },
    kg: { factor: 1000, label: "千克" },
    t: { factor: 1_000_000, label: "吨" },
    lb: { factor: 453.59237, label: "磅" },
    oz: { factor: 28.349523125, label: "盎司" },
    jin: { factor: 500, label: "斤" },
    liang: { factor: 50, label: "两" },
  },
  volume: {
    ml: { factor: 0.001, label: "毫升" },
    l: { factor: 1, label: "升" },
    m3: { factor: 1000, label: "立方米" },
    gal: { factor: 3.785411784, label: "美制加仑" },
    floz: { factor: 0.0295735295625, label: "美制液体盎司" },
  },
  area: {
    cm2: { factor: 0.0001, label: "平方厘米" },
    m2: { factor: 1, label: "平方米" },
    ha: { factor: 10_000, label: "公顷" },
    km2: { factor: 1_000_000, label: "平方千米" },
    acre: { factor: 4046.8564224, label: "英亩" },
    mu: { factor: 666.6666667, label: "亩" },
    ping: { factor: 3.305785124, label: "坪" },
  },
  speed: {
    "m/s": { factor: 1, label: "米/秒" },
    "km/h": { factor: 1 / 3.6, label: "千米/时" },
    mph: { factor: 0.44704, label: "英里/时" },
    knot: { factor: 1852 / 3600, label: "节" },
  },
  data: {
    b: { factor: 1, label: "字节" },
    kb: { factor: 1024, label: "KB" },
    mb: { factor: 1024 ** 2, label: "MB" },
    gb: { factor: 1024 ** 3, label: "GB" },
    tb: { factor: 1024 ** 4, label: "TB" },
  },
  time: {
    s: { factor: 1, label: "秒" },
    min: { factor: 60, label: "分钟" },
    h: { factor: 3600, label: "小时" },
    day: { factor: 86_400, label: "天" },
    week: { factor: 604_800, label: "周" },
  },
  pressure: {
    pa: { factor: 1, label: "帕" },
    kpa: { factor: 1000, label: "千帕" },
    bar: { factor: 100_000, label: "巴" },
    atm: { factor: 101_325, label: "标准大气压" },
    psi: { factor: 6894.757293168, label: "psi" },
    mmhg: { factor: 133.322387415, label: "毫米汞柱" },
  },
  energy: {
    j: { factor: 1, label: "焦耳" },
    kj: { factor: 1000, label: "千焦" },
    cal: { factor: 4.184, label: "卡路里" },
    kcal: { factor: 4184, label: "千卡" },
    kwh: { factor: 3_600_000, label: "千瓦时（度）" },
  },
};

const UNIT_ALIASES: Record<string, string> = {
  毫米: "mm", 厘米: "cm", 米: "m", 千米: "km", 公里: "km", 英寸: "in",
  英尺: "ft", 码: "yd", 英里: "mi", 海里: "nmi",
  毫克: "mg", 克: "g", 千克: "kg", 公斤: "kg", 吨: "t", 磅: "lb",
  盎司: "oz", 斤: "jin", 两: "liang",
  毫升: "ml", 升: "l", 立方米: "m3", 加仑: "gal",
  平方厘米: "cm2", 平方米: "m2", 公顷: "ha", 平方千米: "km2",
  平方公里: "km2", 英亩: "acre", 亩: "mu", 坪: "ping",
  "米/秒": "m/s", "千米/时": "km/h", "公里/小时": "km/h",
  "kmh": "km/h", 节: "knot",
  字节: "b", 秒: "s", 分钟: "min", 分: "min", 小时: "h", 天: "day",
  日: "day", 周: "week", 星期: "week",
  帕: "pa", 千帕: "kpa", 巴: "bar", 大气压: "atm",
  焦耳: "j", 千焦: "kj", 卡路里: "cal", 千卡: "kcal", 度: "kwh",
  摄氏度: "c", 华氏度: "f", 开尔文: "k", "°c": "c", "°f": "f",
  celsius: "c", fahrenheit: "f", kelvin: "k",
  inch: "in", inches: "in", foot: "ft", feet: "ft", yard: "yd",
  mile: "mi", miles: "mi", pound: "lb", pounds: "lb", ounce: "oz",
  liter: "l", litre: "l", gallon: "gal", hour: "h", hours: "h",
  minute: "min", minutes: "min", second: "s", seconds: "s",
};

function normalizeUnit(raw: string): string {
  const trimmed = raw.trim().toLowerCase().replace(/\s+/g, "");
  return UNIT_ALIASES[trimmed] ?? UNIT_ALIASES[raw.trim()] ?? trimmed;
}

export function convertUnit(
  value: number,
  fromRaw: string,
  toRaw: string,
): { result: number; fromLabel: string; toLabel: string } {
  const from = normalizeUnit(fromRaw);
  const to = normalizeUnit(toRaw);
  const tempLabel: Record<string, string> = { c: "摄氏度", f: "华氏度", k: "开尔文" };
  if (from in tempLabel || to in tempLabel) {
    if (!(from in tempLabel) || !(to in tempLabel)) {
      throw new Error("温度只能在摄氏度/华氏度/开尔文之间换算");
    }
    const celsius =
      from === "c" ? value : from === "f" ? ((value - 32) * 5) / 9 : value - 273.15;
    const result =
      to === "c" ? celsius : to === "f" ? (celsius * 9) / 5 + 32 : celsius + 273.15;
    return {
      result,
      fromLabel: tempLabel[from] ?? from,
      toLabel: tempLabel[to] ?? to,
    };
  }
  for (const group of Object.values(UNIT_TABLE)) {
    const fromDef = group[from];
    const toDef = group[to];
    if (fromDef && toDef) {
      return {
        result: (value * fromDef.factor) / toDef.factor,
        fromLabel: `${fromDef.label}（${from}）`,
        toLabel: `${toDef.label}（${to}）`,
      };
    }
    if (fromDef || toDef) {
      throw new Error(
        `「${fromRaw}」和「${toRaw}」不是同一类单位，不能互相换算`,
      );
    }
  }
  throw new Error(
    `不认识单位「${fromRaw}」或「${toRaw}」。支持长度/质量/体积/面积/速度/数据/时间/压力/能量/温度，如 km→mi、斤→kg、°C→°F、MB→GB`,
  );
}

// ---- date_calc ------------------------------------------------------
// operation: diff（两日期相差天数）/ add（日期加减）/ weekday /
// until（距某日期还有多少天）。日期按 YYYY-MM-DD 解析（本地
// 日期语义，不带时区偏移坑）。

function parseDateOnly(raw: string): Date {
  const match = raw.trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (!match) {
    throw new Error(`日期「${raw}」看不懂，请用 YYYY-MM-DD 格式`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw new Error(`日期「${raw}」不存在`);
  }
  return date;
}

function formatDateOnly(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

const WEEKDAYS = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];

export function dateCalc(args: {
  operation: string;
  date: string;
  otherDate?: string;
  amount?: number;
  unit?: string;
  today?: string;
}): string {
  const base = parseDateOnly(args.date);
  switch (args.operation) {
    case "weekday":
      return `${formatDateOnly(base)} 是${WEEKDAYS[base.getUTCDay()]}`;
    case "diff": {
      if (!args.otherDate) throw new Error("diff 需要 other_date");
      const other = parseDateOnly(args.otherDate);
      const days = Math.round((other.getTime() - base.getTime()) / 86_400_000);
      const abs = Math.abs(days);
      const parts: string[] = [`相差 ${abs} 天`];
      if (abs >= 7) parts.push(`约 ${(abs / 7).toFixed(1)} 周`);
      if (abs >= 30) parts.push(`约 ${(abs / 30.44).toFixed(1)} 个月`);
      if (abs >= 365) parts.push(`约 ${(abs / 365.25).toFixed(2)} 年`);
      return `${formatDateOnly(base)} 到 ${formatDateOnly(other)}：${parts.join("，")}${days < 0 ? "（后者在前）" : ""}`;
    }
    case "add": {
      const amount = args.amount;
      if (typeof amount !== "number" || !Number.isFinite(amount)) {
        throw new Error("add 需要 amount（可为负数）");
      }
      const unit = (args.unit ?? "day").toLowerCase();
      const result = new Date(base.getTime());
      if (unit === "day" || unit === "天" || unit === "日") {
        result.setUTCDate(result.getUTCDate() + amount);
      } else if (unit === "week" || unit === "周") {
        result.setUTCDate(result.getUTCDate() + amount * 7);
      } else if (
        unit === "month" || unit === "月" || unit === "个月" ||
        unit === "year" || unit === "年"
      ) {
        // 月/年加减钳制日：2026-01-31 + 1 月 = 2026-02-28，
        // 不让 JS Date 溢出成 03-03。
        const months = unit === "year" || unit === "年" ? amount * 12 : amount;
        const day = result.getUTCDate();
        result.setUTCDate(1);
        result.setUTCMonth(result.getUTCMonth() + months);
        const lastDay = new Date(
          Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0),
        ).getUTCDate();
        result.setUTCDate(Math.min(day, lastDay));
      } else {
        throw new Error("unit 只支持 day/week/month/year");
      }
      const unitLabel =
        unit === "week" || unit === "周"
          ? "周"
          : unit === "month" || unit === "月" || unit === "个月"
            ? "个月"
            : unit === "year" || unit === "年"
              ? "年"
              : "天";
      return `${formatDateOnly(base)} ${amount >= 0 ? "加" : "减"} ${Math.abs(amount)} ${unitLabel} = ${formatDateOnly(result)}（${WEEKDAYS[result.getUTCDay()]}）`;
    }
    case "until": {
      const today = args.today ? parseDateOnly(args.today) : parseDateOnly(
        new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" }).format(new Date()),
      );
      const days = Math.round((base.getTime() - today.getTime()) / 86_400_000);
      if (days === 0) return `${formatDateOnly(base)} 就是今天（${WEEKDAYS[base.getUTCDay()]}）`;
      return days > 0
        ? `距 ${formatDateOnly(base)}（${WEEKDAYS[base.getUTCDay()]}）还有 ${days} 天`
        : `${formatDateOnly(base)}（${WEEKDAYS[base.getUTCDay()]}）已经过去 ${-days} 天`;
    }
    default:
      throw new Error("operation 只支持 diff/add/weekday/until");
  }
}

// ---- weather（Open-Meteo 免费公开接口，无需 Key） --------------------
// 地理编码 + 预报两个固定域名；WMO 天气代码转中文。数据来源
// 在结果里如实标注，查不到城市就说查不到。

const WMO_CODES: Record<number, string> = {
  0: "晴", 1: "大致晴朗", 2: "多云", 3: "阴",
  45: "雾", 48: "雾凇",
  51: "小毛毛雨", 53: "毛毛雨", 55: "大毛毛雨",
  56: "冻毛毛雨", 57: "大冻毛毛雨",
  61: "小雨", 63: "中雨", 65: "大雨",
  66: "冻雨", 67: "大冻雨",
  71: "小雪", 73: "中雪", 75: "大雪", 77: "雪粒",
  80: "小阵雨", 81: "阵雨", 82: "大阵雨",
  85: "小阵雪", 86: "大阵雪",
  95: "雷暴", 96: "雷暴伴小冰雹", 99: "雷暴伴大冰雹",
};

export function weatherCodeLabel(code: unknown): string {
  return typeof code === "number" ? (WMO_CODES[code] ?? `天气代码 ${code}`) : "未知";
}

export function formatWeather(args: {
  placeName: string;
  adminLine: string;
  forecast: unknown;
}): string {
  const root = (args.forecast ?? {}) as Record<string, unknown>;
  const current = (root.current ?? {}) as Record<string, unknown>;
  const daily = (root.daily ?? {}) as Record<string, unknown>;
  const lines: string[] = [
    `${args.placeName}${args.adminLine ? `（${args.adminLine}）` : ""}天气（来源 Open-Meteo，免费公开接口）：`,
  ];
  if (typeof current.temperature_2m === "number") {
    const parts = [
      `现在 ${weatherCodeLabel(current.weather_code)}，${current.temperature_2m}°C`,
    ];
    if (typeof current.apparent_temperature === "number") {
      parts.push(`体感 ${current.apparent_temperature}°C`);
    }
    if (typeof current.relative_humidity_2m === "number") {
      parts.push(`湿度 ${current.relative_humidity_2m}%`);
    }
    if (typeof current.wind_speed_10m === "number") {
      parts.push(`风速 ${current.wind_speed_10m} km/h`);
    }
    if (typeof current.time === "string") {
      parts.push(`观测时间 ${current.time.replace("T", " ")}`);
    }
    lines.push(parts.join("，"));
  }
  const days = Array.isArray(daily.time) ? daily.time : [];
  const maxes = Array.isArray(daily.temperature_2m_max) ? daily.temperature_2m_max : [];
  const mins = Array.isArray(daily.temperature_2m_min) ? daily.temperature_2m_min : [];
  const codes = Array.isArray(daily.weather_code) ? daily.weather_code : [];
  const rains = Array.isArray(daily.precipitation_probability_max)
    ? daily.precipitation_probability_max
    : [];
  for (let i = 0; i < days.length; i += 1) {
    const parts = [
      `${String(days[i])} ${weatherCodeLabel(codes[i])}`,
      `${String(mins[i] ?? "?")}~${String(maxes[i] ?? "?")}°C`,
    ];
    if (typeof rains[i] === "number") parts.push(`降水概率最高 ${rains[i]}%`);
    lines.push(parts.join("，"));
  }
  if (lines.length === 1) {
    return `${args.placeName} 的天气接口没有返回可用数据，请换个城市名再试，或用 web_search 查。`;
  }
  return lines.join("\n");
}

// ---- exchange_rate（Frankfurter / ECB 参考汇率，免费无 Key） -------

export const CURRENCY_NAMES: Record<string, string> = {
  CNY: "人民币", USD: "美元", EUR: "欧元", JPY: "日元", GBP: "英镑",
  HKD: "港币", TWD: "新台币", KRW: "韩元", AUD: "澳元", CAD: "加元",
  CHF: "瑞士法郎", SGD: "新加坡元", NZD: "新西兰元", THB: "泰铢",
  MYR: "马来西亚林吉特", IDR: "印尼盾", PHP: "菲律宾比索",
  INR: "印度卢比", RUB: "卢布", BRL: "巴西雷亚尔", MXN: "墨西哥比索",
  ZAR: "南非兰特", SEK: "瑞典克朗", NOK: "挪威克朗", DKK: "丹麦克朗",
  PLN: "波兰兹罗提", TRY: "土耳其里拉", ILS: "以色列谢克尔",
  AED: "阿联酋迪拉姆", CZK: "捷克克朗", HUF: "匈牙利福林",
  ISK: "冰岛克朗", RON: "罗马尼亚列伊", BGN: "保加利亚列夫",
  HRK: "克罗地亚库纳",
};

const CURRENCY_ALIASES: Record<string, string> = {
  人民币: "CNY", 块钱: "CNY", 美元: "USD", 美金: "USD", 欧元: "EUR",
  日元: "JPY", 英镑: "GBP", 港币: "HKD", 港元: "HKD", 新台币: "TWD",
  台币: "TWD", 韩元: "KRW", 澳元: "AUD", 加元: "CAD", 瑞郎: "CHF",
  新加坡元: "SGD", 新币: "SGD", 泰铢: "THB", 卢布: "RUB",
  印度卢比: "INR", 卢比: "INR",
};

export function normalizeCurrency(raw: string): string {
  const trimmed = raw.trim();
  return CURRENCY_ALIASES[trimmed] ?? trimmed.toUpperCase();
}

export function formatExchangeRate(args: {
  from: string;
  to: string;
  amount: number;
  payload: unknown;
}): string {
  const root = (args.payload ?? {}) as Record<string, unknown>;
  const rates = (root.rates ?? {}) as Record<string, unknown>;
  const rate = rates[args.to];
  if (typeof rate !== "number" || rate <= 0) {
    return `汇率接口没有返回 ${args.from}→${args.to} 的汇率（Frankfurter 只支持欧洲央行公布的主要货币）。请确认货币代码，或用 web_search 查。`;
  }
  const date = typeof root.date === "string" ? root.date : "";
  const fromName = CURRENCY_NAMES[args.from] ?? args.from;
  const toName = CURRENCY_NAMES[args.to] ?? args.to;
  const converted = args.amount * rate;
  return [
    `汇率（来源 Frankfurter，欧洲央行参考汇率${date ? `，${date}` : ""}；非实时交易价）：`,
    `1 ${args.from}（${fromName}）= ${formatNumber(rate)} ${args.to}（${toName}）`,
    args.amount !== 1
      ? `${formatNumber(args.amount)} ${args.from} ≈ ${formatNumber(Math.round(converted * 100) / 100)} ${args.to}`
      : `1 ${args.to} ≈ ${formatNumber(Math.round((1 / rate) * 10000) / 10000)} ${args.from}`,
  ].join("\n");
}

// ---- translate（MyMemory 免费接口，额度有限） -----------------------
// 免费匿名额度用完时接口返回 429 警告文本：如实标注不可用，
// 让模型自己翻译并说明是模型翻译，不拿警告文本冒充译文。

export function formatTranslate(args: {
  text: string;
  from: string;
  to: string;
  payload: unknown;
}): { text: string; ok: boolean } {
  const root = (args.payload ?? {}) as Record<string, unknown>;
  const data = (root.responseData ?? {}) as Record<string, unknown>;
  const translated =
    typeof data.translatedText === "string" ? data.translatedText.trim() : "";
  const status = root.responseStatus;
  if (
    !translated ||
    status === 429 ||
    status === "429" ||
    /MYMEMORY WARNING|YOU USED ALL AVAILABLE/i.test(translated)
  ) {
    return {
      text: "翻译接口（MyMemory 免费额度）当前不可用或额度已用完。请你自己完成翻译，并在回复里说明这是模型翻译、不是机翻接口结果；需要查证的术语可用 web_search 核对。",
      ok: false,
    };
  }
  const matches = Array.isArray(root.matches) ? root.matches : [];
  const alternatives: string[] = [];
  for (const raw of matches) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as Record<string, unknown>;
    const candidate =
      typeof entry.translation === "string" ? entry.translation.trim() : "";
    if (candidate && candidate !== translated && !alternatives.includes(candidate)) {
      alternatives.push(candidate);
    }
    if (alternatives.length >= 3) break;
  }
  const lines = [
    `机翻结果（来源 MyMemory，${args.from} → ${args.to}；请结合上下文润色，不要原样照抄生硬译法）：`,
    translated,
  ];
  if (alternatives.length > 0) {
    lines.push(`其他译法参考：${alternatives.join("；")}`);
  }
  return { text: lines.join("\n"), ok: true };
}
