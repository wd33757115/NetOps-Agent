"""定时任务的频率模型。

解析与校验委托 celery 自带的 crontab_parser（celery.schedules.schedules），
不做自研 cron 方言；预设（每天/每周/每月）编译成标准 5 段 cron 表达式，
槽位推进复用已验证的日跳格循环。墙上时间按传入时区解释（默认北京，
平台约定；服务层为每任务传入 ZoneInfo）。
"""

import re
from datetime import datetime, timedelta

from celery.schedules import crontab_parser
from src.platform.clock import BEIJING

_MINUTE = crontab_parser(60)
_HOUR = crontab_parser(24)
_DOM = crontab_parser(31, 1)
_MONTH = crontab_parser(12, 1)
_DOW = crontab_parser(7)  # celery：0=周日，1=周一…6=周六

_WEEKDAY_NAMES = ("周一", "周二", "周三", "周四", "周五", "周六", "周日")

_FIELD_PARSERS = (
    ("minute", 0, 59, _MINUTE),
    ("hour", 0, 23, _HOUR),
    ("dom", 1, 31, _DOM),
    ("month", 1, 12, _MONTH),
    ("dow", 0, 6, _DOW),
)


class CronError(ValueError):
    """表达式非法；message 面向用户可直接展示。"""


def describe_weekday(weekday: int) -> str:
    return _WEEKDAY_NAMES[weekday]


def validate_time_of_day(value: str) -> str:
    """规整 HH:MM，非法时抛 CronError。"""
    parts = value.strip().split(":")
    if len(parts) != 2 or not all(p.isdigit() for p in parts):
        raise CronError("执行时间格式应为 HH:MM")
    hour, minute = int(parts[0]), int(parts[1])
    if not (0 <= hour <= 23 and 0 <= minute <= 59):
        raise CronError("执行时间超出范围")
    return f"{hour:02d}:{minute:02d}"


def build_cron(kind: str, *, time_of_day: str, weekday: int | None = None,
               month_day: int | None = None, cron_expr: str | None = None) -> str:
    """把预设频率编译为标准 cron；kind=cron 时校验用户表达式本身。"""
    if kind == "daily":
        return f"{_minute_of(time_of_day)} {_hour_of(time_of_day)} * * *"
    if kind == "weekly":
        if weekday is None or not 0 <= weekday <= 6:
            raise CronError("每周执行需要 0-6 的星期（0=周一）")
        # 平台内部 0=周一；cron 1=周一，0=周日
        cron_dow = (weekday + 1) % 7
        return f"{_minute_of(time_of_day)} {_hour_of(time_of_day)} * * {cron_dow}"
    if kind == "monthly":
        if month_day is None or not 1 <= month_day <= 31:
            raise CronError("每月执行需要 1-31 的日期")
        return f"{_minute_of(time_of_day)} {_hour_of(time_of_day)} {month_day} * *"
    if kind == "cron":
        if not cron_expr or not cron_expr.strip():
            raise CronError("自定义频率需要 cron 表达式")
        parse(cron_expr)
        return " ".join(cron_expr.strip().split())
    raise CronError("不支持的执行频率类型")


def _minute_of(time_of_day: str) -> int:
    return int(time_of_day.split(":")[1])


def _hour_of(time_of_day: str) -> int:
    return int(time_of_day.split(":")[0])


def _normalize_field(raw: str, low: int, high: int) -> str:
    """把常见书写规范成 celery crontab_parser 接受的形式。

    celery 仅支持 ``*/step`` 与 ``range/step``；标准 cron 的单值步长
    ``N/step`` 规范化为 ``N-max/step``。dow 的 7 视作周日（0）：celery
    的 dow parser（0-6）对任何位置的 7 都报错，这里在值位置规范化——
    支持 ``7``、``7/step``、``X-7`` 范围端点与列表项；步长位置的 7
    （``*/7``）与范围+步长混合的端点（``X-7/step``）不规范化，维持
    celery 原生报错（后者语义无法用 celery 的 range/step 表达）。
    """
    normalized = raw.strip()
    if low == 0 and high == 6:
        # 1) 7-7（起止都是周日）→ 0（先于 X-7 处理，否则被范围规则抢先）
        normalized = re.sub(r"(?<![/\d])7-7(?![\d/])", "0", normalized)
        # 2) X-7 范围端点（无步长）：1-7 → 1-6,0；0-7 → 0-6,0
        normalized = re.sub(r"(?<![/\d])(\d+)-7(?![\d/])", r"\1-6,0", normalized)
        # 3) 其余值位置的 7 → 0（独立值 / 列表项 / 单值步长起点 7/step；
        #    7-6 这类非法区间被顺手救成 0-6，宽容处理）。步长位置的 7
        #    （*/7）前面是 /，lookbehind 排除；X-7/step 混合端点的 7 前面
        #    是 -，同样排除——语义无法用 celery range/step 表达，保持报错。
        normalized = re.sub(r"(?<![/\d-])7(?!\d)", "0", normalized)
    normalized = re.sub(
        r"(?<![\w*-])(\d+)/(\d+)$",
        lambda m: f"{m.group(1)}-{high}/{m.group(2)}",
        normalized,
    )
    return normalized


def parse(expr: str) -> dict:
    """解析标准 5 段 cron（经 celery crontab_parser 校验）。

    返回各字段允许值集合，并附带 dom/dow 是否为通配（标准 cron 的 dom+dow
    同时受限时按并集匹配，否则按交集匹配，见 next_after）。
    """
    fields = expr.strip().split()
    if len(fields) != 5:
        raise CronError("cron 表达式应为 5 段：分 时 日 月 周")
    parsed: dict = {}
    for (name, low, high, parser), raw in zip(_FIELD_PARSERS, fields):
        normalized = _normalize_field(raw, low, high)
        try:
            parsed[name] = set(parser.parse(normalized))
        except Exception as exc:
            raise CronError(f"cron 表达式 {name} 字段非法：{raw}") from exc
    if not parsed["minute"] or not parsed["hour"] or not parsed["dom"] or not parsed["month"] or not parsed["dow"]:
        raise CronError("cron 表达式存在空字段")
    parsed["dom_wild"] = fields[2].strip() == "*"
    parsed["dow_wild"] = fields[4].strip() == "*"
    return parsed


def _as_beijing(moment: datetime, tz=None) -> datetime:
    """naive 视为该时区（默认北京）墙上时间；aware 统一换算到该时区。"""
    zone = tz or BEIJING
    if moment.tzinfo is None:
        return moment.replace(tzinfo=zone)
    return moment.astimezone(zone)


def _cron_dow(moment: datetime) -> int:
    """Python weekday()（周一=0）转 cron dow（周日=0，周一=1）。"""
    return (moment.weekday() + 1) % 7


def next_after(expr: str, after: datetime | None = None, tz=None) -> datetime:
    """表达式在 after 之后的下一个触发时刻（该时区墙上时间，naive；默认北京）。"""
    zone = tz or BEIJING
    fields = parse(expr)
    moment = _as_beijing(after or datetime.now(zone), tz).replace(
        second=0, microsecond=0
    ) + timedelta(minutes=1)
    limit = moment + timedelta(days=366 * 5)
    while moment < limit:
        if moment.month not in fields["month"]:
            year, month = (moment.year + 1, 1) if moment.month == 12 else (moment.year, moment.month + 1)
            moment = datetime(year, month, 1, tzinfo=zone)
            continue
        day_ok = moment.day in fields["dom"]
        dow_ok = _cron_dow(moment) in fields["dow"]
        if fields["dom_wild"] and fields["dow_wild"]:
            day_match = True
        elif fields["dom_wild"]:
            day_match = dow_ok
        elif fields["dow_wild"]:
            day_match = day_ok
        else:
            day_match = day_ok or dow_ok
        if not day_match:
            moment = (moment + timedelta(days=1)).replace(hour=0, minute=0)
            continue
        if moment.hour not in fields["hour"]:
            moment = (moment + timedelta(hours=1)).replace(minute=0)
            continue
        if moment.minute not in fields["minute"]:
            moment += timedelta(minutes=1)
            continue
        return moment.replace(tzinfo=None)
    raise CronError("cron 表达式在五年内没有可执行的时点")


def occurrences_between(expr: str, start: datetime, end: datetime, tz=None) -> list[datetime]:
    """[start, end] 窗口内的全部触发时刻（该时区墙上时间，naive，升序）。"""
    result: list[datetime] = []
    cursor = _as_beijing(start, tz).replace(second=0, microsecond=0)
    limit = _as_beijing(end, tz).replace(tzinfo=None)
    guard = 0
    while guard < OCCURRENCE_GUARD:
        guard += 1
        try:
            moment = next_after(expr, cursor - timedelta(minutes=1), tz)
        except CronError:
            break
        if moment > limit:
            break
        result.append(moment)
        cursor = moment + timedelta(minutes=1)
    return result


OCCURRENCE_GUARD = 1500


def last_before(expr: str, before: datetime, tz=None) -> datetime | None:
    """before 之前（不含）最近的触发时刻（该时区墙上时间，naive）；窗口内没有则 None。

    只供 occurrences_between 展开被 OCCURRENCE_GUARD 截断时兜底——高频
    cron（每分钟/每几分钟）长停摆后正向展开的末位是陈旧槽位而非最近一个。
    逐分钟回退用 next_after 跳算判断，高频表达式几十次迭代内命中；低频
    表达式（每周/每月）回退窗口（1500 分钟 ≈ 25 小时）内找不到即返回
    None，由调用方放弃补发。
    """
    cursor = _as_beijing(before, tz).replace(second=0, microsecond=0, tzinfo=None) - timedelta(minutes=1)
    for _ in range(OCCURRENCE_GUARD):
        try:
            moment = next_after(expr, cursor - timedelta(minutes=1), tz)
        except CronError:
            return None
        moment = moment.replace(second=0, microsecond=0)
        if moment <= cursor:
            return moment
        cursor -= timedelta(minutes=1)
    return None


def describe(kind: str, *, time_of_day: str, weekday: int | None = None,
             month_day: int | None = None, cron_expr: str | None = None) -> str:
    """给日程/列表展示的一句话频率描述。"""
    if kind == "daily":
        return f"每天 {time_of_day}"
    if kind == "weekly":
        return f"每{describe_weekday(weekday or 0)} {time_of_day}"
    if kind == "monthly":
        return f"每月 {month_day} 日 {time_of_day}"
    return f"自定义 {cron_expr or ''}".strip()
