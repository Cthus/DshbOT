#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
GitHub 日报自动生成器（免密钥，纯标准库）

板块：
  1. GitHub Trending 日榜（github.com/trending?since=daily，HTML 抓取，best-effort）
  2. 近 7 天新建高 star 项目（Search API，JSON，稳定）
  3. 与 DSH / MCP / game-automation / Live2D 等方向的关联命中
  4. Cthus 收藏夹近况（可选：公开 stars，或带 token 的 /user/starred）

设计给 GitHub Actions 定时跑，也可本地 `python scripts/daily_report.py`。
- 公开数据不需要任何 token；GITHUB_TOKEN（Actions 内置）只用于提高 API 配额与提交回仓库。
- 推送渠道（Telegram / Server酱 / 企业微信或通用 webhook）全部可选，未配置即跳过；
  推送失败只记录异常类型，绝不打印 URL/token，也不影响报告生成与提交。
- Cthus 收藏夹：配置 CTHUS_GITHUB_USER（公开）或 CTHUS_TOKEN（PAT，/user/starred、
  私有收藏或更高配额）。未配置时该节只写一行跳过说明。token 只从环境变量/Secrets 读，
  不要写进聊天或日志。
"""
from __future__ import annotations

import html
import json
import os
import re
import sys
import urllib.request
import urllib.parse
from datetime import datetime, timedelta, timezone
from pathlib import Path

BEIJING = timezone(timedelta(hours=8))
REPO_ROOT = Path(__file__).resolve().parent.parent
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
)

# 方向关联：命中 name / description / topics 即归到对应分组。
INTERESTS = [
    ("DSH / DeepSeek Harness", [
        "dsh", "dshbot", "deepseek-harness", "deepseek harness", "deepseekharness",
    ]),
    ("MCP / Model Context Protocol", [
        "mcp", "model context protocol", "model-context-protocol", "modelcontextprotocol",
    ]),
    ("游戏自动化 game-automation", [
        "game-automation", "game automation", "gamebot", "game bot",
        "unity automation", "图像识别", "自动挂机", "脚本挂机",
    ]),
    ("Live2D", [
        "live2d", "live-2d", "live2d cubism", "cubism",
    ]),
]


# ---------------- 基础 HTTP ----------------

def http_get(url, *, token=None, accept=None, timeout=25):
    headers = {"User-Agent": USER_AGENT, "Accept-Language": "en-US,en;q=0.9"}
    if accept:
        headers["Accept"] = accept
    if token:
        headers["Authorization"] = "Bearer " + token
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read()
        charset = resp.headers.get_content_charset() or "utf-8"
        return resp.status, raw.decode(charset, "replace")


def http_post(url, body, *, content_type="application/json", timeout=20):
    headers = {"User-Agent": USER_AGENT, "Content-Type": content_type}
    if isinstance(body, bytes):
        data = body
    elif isinstance(body, str):
        data = body.encode("utf-8")
    else:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(url, data=data, headers=headers, method="POST")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        resp.read()
        return resp.status


def strip_tags(value):
    if not value:
        return ""
    value = re.sub(r"<[^>]+>", "", value)
    value = html.unescape(value)
    return re.sub(r"\s+", " ", value).strip()


# ---------------- Trending 日榜（HTML，best-effort） ----------------

def fetch_trending(since="daily"):
    url = "https://github.com/trending?" + urllib.parse.urlencode({"since": since})
    status, text = http_get(url)
    if status != 200:
        return [], "trending HTTP %s" % status
    repos = []
    for block in re.split(r"<article\b", text)[1:]:
        m = re.search(r'<h2[^>]*>\s*<a[^>]+href="/([^"/]+/[^"/]+)"', block, re.S)
        if not m:
            continue
        full = re.sub(r"\s+", "", m.group(1))

        desc = ""
        dm = re.search(r'<p[^>]*class="[^"]*col-9[^"]*"[^>]*>(.*?)</p>', block, re.S | re.I)
        if dm:
            desc = strip_tags(dm.group(1))

        lang = ""
        lm = re.search(r'itemprop="programmingLanguage"[^>]*>(.*?)<', block, re.S)
        if lm:
            lang = strip_tags(lm.group(1))

        total = ""
        sm = re.search(
            r'href="/' + re.escape(full) + r'/stargazers"[^>]*>(.*?)</a>',
            block, re.S | re.I,
        )
        if sm:
            total = strip_tags(sm.group(1))

        today = ""
        tm = re.search(r"([\d,]+)\s+stars?\s+(today|this week|this month)", block, re.I)
        if tm:
            today = re.sub(r"\s+", " ", tm.group(0)).strip()

        topics = re.findall(r'href="/topics/([^"/]+)"', block)

        repos.append({
            "full": full,
            "url": "https://github.com/" + full,
            "desc": desc,
            "lang": lang,
            "stars": total,
            "today": today,
            "topics": [t.lower() for t in topics],
        })
    return repos, ""


# ---------------- 近 7 天新项目（Search API，JSON） ----------------

def fetch_recent_new(days=7, per_page=15, token=None):
    since = (datetime.now(BEIJING) - timedelta(days=days)).date().isoformat()
    params = {
        "q": "created:>" + since,
        "sort": "stars",
        "order": "desc",
        "per_page": str(per_page),
    }
    url = "https://api.github.com/search/repositories?" + urllib.parse.urlencode(params)
    status, text = http_get(url, token=token, accept="application/vnd.github+json")
    if status != 200:
        return [], "search HTTP %s（可能触发匿名限流，配置 GITHUB_TOKEN 可提高配额）" % status
    data = json.loads(text)
    items = []
    for it in data.get("items", []):
        items.append({
            "full": it.get("full_name") or "",
            "url": it.get("html_url") or "",
            "desc": (it.get("description") or "").strip(),
            "stars": it.get("stargazers_count"),
            "lang": it.get("language") or "",
            "topics": it.get("topics") or [],
            "created": (it.get("created_at") or "")[:10],
        })
    return items, ""


# ---------------- 方向关联 ----------------

def match_interests(repo):
    hay = " ".join([
        str(repo.get("full", "")),
        str(repo.get("desc", "")),
        " ".join(repo.get("topics", []) or []),
    ]).lower()
    hits = []
    for label, keywords in INTERESTS:
        if any(kw in hay for kw in keywords):
            hits.append(label)
    return hits


def build_related(trending, recent):
    seen = {}
    for repo in list(trending) + list(recent):
        full = repo.get("full")
        if not full or full in seen:
            continue
        hits = match_interests(repo)
        if hits:
            seen[full] = (repo, hits)
    return list(seen.values())


# ---------------- Cthus 收藏夹（可选） ----------------

def fetch_cthus(*, user=None, token=None, per_page=30):
    if user:
        url = ("https://api.github.com/users/" + urllib.parse.quote(user)
               + "/starred?per_page=" + str(per_page))
    elif token:
        url = "https://api.github.com/user/starred?per_page=" + str(per_page)
    else:
        return None, "未配置 CTHUS_GITHUB_USER 或 CTHUS_TOKEN，跳过收藏夹。"

    status, text = http_get(url, token=token, accept="application/vnd.github.star+json")
    if status != 200:
        return None, "收藏夹请求失败 HTTP %s（不影响其它板块；私有收藏需配置 CTHUS_TOKEN）。" % status

    data = json.loads(text)
    stars = []
    for entry in data if isinstance(data, list) else []:
        if not isinstance(entry, dict):
            continue
        repo = entry.get("repo", entry)
        if not isinstance(repo, dict):
            continue
        starred_at = entry.get("starred_at") or repo.get("updated_at") or ""
        stars.append({
            "full": repo.get("full_name") or "",
            "url": repo.get("html_url") or "",
            "desc": (repo.get("description") or "").strip(),
            "stars": repo.get("stargazers_count"),
            "lang": repo.get("language") or "",
            "topics": repo.get("topics") or [],
            "starred_at": starred_at,
        })

    stars.sort(key=lambda s: str(s.get("starred_at", "")), reverse=True)
    for s in stars:
        s["starred_at"] = str(s.get("starred_at", ""))[:10]
    return stars[:10], ""


# ---------------- Markdown 渲染 ----------------

def fmt_repo_line(index, repo, extra=""):
    topics = repo.get("topics") or []
    topic_md = (" `" + "` `".join(str(t) for t in topics[:6]) + "`") if topics else ""

    meta = []
    if repo.get("lang"):
        meta.append(str(repo["lang"]))
    stars = repo.get("stars")
    if stars not in (None, ""):
        meta.append("⭐ " + str(stars))
    if repo.get("today"):
        meta.append(str(repo["today"]))
    if repo.get("created"):
        meta.append("created " + str(repo["created"]))
    if repo.get("starred_at"):
        meta.append("starred " + str(repo["starred_at"]))

    meta_md = (" · ".join(meta) + topic_md) if (meta or topic_md) else ""
    desc = repo.get("desc") or "（无描述）"

    line = "%d. **[%s](%s)** — %s\n" % (
        index, repo.get("full", ""), repo.get("url", ""), desc,
    )
    if meta_md:
        line += "   " + meta_md + "\n"
    if extra:
        line += "   " + extra + "\n"
    return line


def build_report(now, trending, trend_err, recent, recent_err, related, cthus, cthus_note):
    date_s = now.strftime("%Y-%m-%d")
    weekday = "一二三四五六日"[now.weekday()]
    out = []

    out.append("# GitHub 日报 · %s（周%s）" % (date_s, weekday))
    out.append("")
    out.append("> 自动生成：Trending 日榜 + 近 7 天新项目 + 方向关联（DSH/MCP/game-automation/Live2D）+ Cthus 收藏夹。")
    out.append("> 公开数据免密钥；推送渠道与私有收藏仅从仓库 Secrets/环境变量读取，token 不会进入报告或日志。")
    out.append("")

    out.append("## 🔥 Trending 日榜")
    out.append("")
    if trending:
        for i, repo in enumerate(trending[:15], 1):
            out.append(fmt_repo_line(i, repo).rstrip("\n"))
    else:
        out.append("_今日 Trending 抓取为空或页面结构变化（%s）；可参考下方近 7 天新项目。_"
                  % (trend_err or "无数据"))
    out.append("")

    out.append("## 🆕 近 7 天新项目（按 star）")
    out.append("")
    if recent:
        for i, repo in enumerate(recent[:10], 1):
            out.append(fmt_repo_line(i, repo).rstrip("\n"))
    else:
        out.append("_Search API 未返回数据（%s）。_"
                  % (recent_err or "可能触发匿名限流，配置 GITHUB_TOKEN 可提高配额"))
    out.append("")

    out.append("## 🎯 与你方向相关")
    out.append("")
    if related:
        for i, (repo, hits) in enumerate(related[:12], 1):
            out.append(fmt_repo_line(i, repo, extra="命中：" + "、".join(hits)).rstrip("\n"))
    else:
        out.append("_今日榜单中没有明显命中 DSH / MCP / game-automation / Live2D 的仓库。_")
    out.append("")

    out.append("## ⭐ Cthus 收藏夹近况")
    out.append("")
    if cthus:
        for i, repo in enumerate(cthus[:10], 1):
            out.append(fmt_repo_line(i, repo).rstrip("\n"))
    else:
        out.append("_%s_" % (cthus_note or "未配置收藏夹数据源。"))
    out.append("")

    out.append("---")
    out.append("_生成时间：%s（北京时间）· 由 `.github/workflows/daily-report.yml` 定时运行；公开数据无需 token。_"
              % now.strftime("%Y-%m-%d %H:%M"))
    return "\n".join(out) + "\n"


# ---------------- 可选推送（best-effort，不打印密钥/URL） ----------------

def push_all(title, markdown):
    tg_token = os.getenv("TELEGRAM_BOT_TOKEN") or ""
    tg_chat = os.getenv("TELEGRAM_CHAT_ID") or ""
    if tg_token and tg_chat:
        try:
            http_post(
                "https://api.telegram.org/bot" + tg_token + "/sendMessage",
                {"chat_id": tg_chat, "text": markdown[:3900], "disable_web_page_preview": True},
            )
            print("push: telegram ok")
        except Exception as exc:  # noqa: BLE001
            print("push: telegram failed: " + type(exc).__name__)

    serverchan_key = os.getenv("SERVERCHAN_KEY") or ""
    if serverchan_key:
        try:
            form = urllib.parse.urlencode({"title": title, "desp": markdown}).encode("utf-8")
            http_post(
                "https://sctapi.ftqq.com/" + serverchan_key + ".send",
                form,
                content_type="application/x-www-form-urlencoded",
            )
            print("push: serverchan ok")
        except Exception as exc:  # noqa: BLE001
            print("push: serverchan failed: " + type(exc).__name__)

    wecom = os.getenv("WECOM_WEBHOOK") or ""
    generic = os.getenv("GENERIC_WEBHOOK_URL") or ""
    if wecom or generic:
        try:
            if wecom:
                payload = {"msgtype": "text", "text": {"content": title + "\n\n" + markdown[:3500]}}
                http_post(wecom, payload)
            else:
                http_post(generic, {"title": title, "text": markdown})
            print("push: webhook ok")
        except Exception as exc:  # noqa: BLE001
            print("push: webhook failed: " + type(exc).__name__)


# ---------------- 主流程 ----------------

def main():
    now = datetime.now(BEIJING)
    gh_token = os.getenv("GITHUB_TOKEN") or None
    cthus_user = os.getenv("CTHUS_GITHUB_USER") or None
    cthus_pat = os.getenv("CTHUS_TOKEN") or None

    trending, trend_err = [], ""
    try:
        trending, trend_err = fetch_trending()
    except Exception as exc:  # noqa: BLE001
        trend_err = type(exc).__name__
        print("trending fetch failed: " + trend_err)

    recent, recent_err = [], ""
    try:
        recent, recent_err = fetch_recent_new(token=gh_token)
    except Exception as exc:  # noqa: BLE001
        recent_err = type(exc).__name__
        print("recent search failed: " + recent_err)

    related = []
    try:
        related = build_related(trending, recent)
    except Exception as exc:  # noqa: BLE001
        print("related build failed: " + type(exc).__name__)

    cthus, cthus_note = None, ""
    try:
        if cthus_user:
            cthus, cthus_note = fetch_cthus(user=cthus_user, token=(cthus_pat or gh_token))
        elif cthus_pat:
            cthus, cthus_note = fetch_cthus(token=cthus_pat)
        else:
            cthus_note = "未配置 CTHUS_GITHUB_USER 或 CTHUS_TOKEN，跳过收藏夹。"
    except Exception as exc:  # noqa: BLE001
        cthus_note = "收藏夹抓取失败（%s），不影响其它板块。" % type(exc).__name__
        print("cthus fetch failed: " + type(exc).__name__)

    markdown = build_report(
        now, trending, trend_err, recent, recent_err, related, cthus, cthus_note,
    )

    report_dir = Path(os.getenv("REPORT_DIR") or str(REPO_ROOT / "reports"))
    report_dir.mkdir(parents=True, exist_ok=True)
    out_path = report_dir / (now.strftime("%Y-%m-%d") + ".md")
    out_path.write_text(markdown, encoding="utf-8")
    print("wrote " + str(out_path) + " (" + str(len(markdown)) + " chars)")

    try:
        push_all("GitHub 日报 " + now.strftime("%Y-%m-%d"), markdown)
    except Exception as exc:  # noqa: BLE001
        print("push skipped: " + type(exc).__name__)

    return 0


if __name__ == "__main__":
    sys.exit(main())
