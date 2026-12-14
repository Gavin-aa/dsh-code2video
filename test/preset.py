"""预设 patch 的结构检查。

为什么需要它：预设里有两类"不报错但失效"的缺陷，只能靠结构断言抓住。
  1. 少挂 provider（如 tool-workflow 少了 workflow-ptc）→ 工具静默休眠。
  2. 预设子行出现 @local/* 模块 → 预设子行按 dsh 安装基点解析，@local 解析不到，
     整个预设定义的挂载审计失败，表现为「Plugins 里有插件、预设列表里没有它」，
     而声明行仍 active，现象极难定位（已实际踩过）。

用法：<manim-venv>/Scripts/python.exe test/preset.py
"""
import json
import pathlib
import sys

import yaml

ROOT = pathlib.Path(__file__).resolve().parent.parent
PATCH = ROOT / "cordis.patch.yml"
MANIFEST = ROOT / "package.json"


class Loader(yaml.SafeLoader):
    pass


Loader.add_constructor(
    "tag:yaml.org,2002:js", lambda l, n: {"__js__": l.construct_scalar(n)}
)

failures = []
checks = 0


def check(label, cond, extra=""):
    global checks
    checks += 1
    if cond:
        print(f"  ok   {label}" + (f"  — {extra}" if extra else ""))
    else:
        failures.append(label)
        print(f"  FAIL {label}" + (f"  — {extra}" if extra else ""))


doc = yaml.load(PATCH.read_text(encoding="utf-8"), Loader=Loader)
manifest = json.loads(MANIFEST.read_text(encoding="utf-8"))
own = manifest["name"]

print("[1] 顶层形状")
check("只有一个 insert", isinstance(doc, list) and len(doc) == 1 and "insert" in doc[0])
rows = doc[0]["insert"]
check("insert 里正好两行（Host 能力行 + 预设行）", len(rows) == 2, str([r.get("id") for r in rows]))

host = next((r for r in rows if r.get("id") == "code2video-tools"), None)
preset_row = next((r for r in rows if r.get("id") == "preset-code2video"), None)
check("存在 Host 能力行 code2video-tools", host is not None)
check("该行模块名与 package.json 一致", host is not None and host.get("name") == own,
      f"{host.get('name') if host else '-'} vs {own}")
check("存在预设行 preset-code2video", preset_row is not None)
check("预设行声明包为 dsh-agent-preset",
      preset_row is not None and preset_row.get("name") == "@deepseek-ai/dsh-agent-preset")

cfg = preset_row["config"]
print("\n[2] 预设声明字段")
check("id 为 code2video", cfg.get("id") == "code2video")
check("有名称与描述", bool(cfg.get("name")) and bool(cfg.get("description")))
check("order 为正整数", isinstance(cfg.get("order"), int) and cfg["order"] > 0, str(cfg.get("order")))

plugins = cfg["plugins"]
ids = [p.get("id") for p in plugins]
print("\n[3] 预设子行")
check("行 id 不重复", len(ids) == len(set(ids)), f"{len(ids)} 行")
local_children = [p.get("name") for p in plugins
                  if not p.get("group") and not str(p.get("name", "")).startswith("@deepseek-ai/")]
check("子行里没有非 @deepseek-ai 模块（否则挂载审计会失败）",
      len(local_children) == 0, ",".join(str(x) for x in local_children) or "无")

print("\n[4] 服务 provider 齐备（防静默休眠）")
groups = [p for p in plugins if p.get("group") is True]
for g in groups:
    children = [c.get("id") for c in (g.get("config") or [])]
    iso = (g.get("isolate") or {})
    if iso.get("workflowEngine"):
        check(f"组 {g['id']} isolate 了 workflowEngine，且 provider 与工具都在",
              "workflow-ptc" in children and "tool-workflow" in children, ",".join(children))
    if iso.get("planMode"):
        check(f"组 {g['id']} isolate 了 planMode 且挂着 plan-mode", "plan-mode" in children)
    if iso.get("compaction") or iso.get("toolResultPruner"):
        check(f"组 {g['id']} 有 compaction 实现", "compaction-basic" in children, ",".join(children))

print("\n[5] 必填配置齐备（漏一个就让整份预设挂载被拒，且行级仍显示 active）")
# 逐条来自各包 README/Schema 的 required 标注；这是踩过两次的坑，必须显式守住。
REQUIRED = {
    "persona": ["prefix"],
    "agent-instructions": ["maxBytes"],
    "tool-fs-search": ["sampleOverCapGlobResults"],
    "tool-todo": ["allowParallelInProgress"],
    "plan-mode": ["section"],
    "tool-subagent": ["provider"],
}
flat = {}
def flatten(rows):
    for r in rows or []:
        if r.get("group") is True:
            flatten(r.get("config"))
        else:
            flat.setdefault(r.get("id"), r.get("config") or {})
flatten(plugins)
for row_id, fields in REQUIRED.items():
    row = flat.get(row_id)
    if row is None:
        check(f"必填配置 {row_id}", False, "该行不存在")
        continue
    missing = [f for f in fields if f not in row]
    check(f"必填配置 {row_id}", len(missing) == 0, "缺 " + ",".join(missing) if missing else "齐")

print("\n[6] skill 根目录")
sk = next((p for p in plugins if p.get("id") == "skill-filesystem"), None)
check("挂了 skill-filesystem", sk is not None)
dirs = (sk or {}).get("config", {}).get("customSkillDirs") or []
check("只有一个 skill 根（避免解析歧义）", len(dirs) == 1, str(len(dirs)))
if dirs:
    expr = dirs[0].get("__js__", "")
    check("用 !!js 求值而非硬编码绝对路径", "skills-video" in expr and "://" not in expr, expr[:60])
check("同时挂了 tool-skill", "tool-skill" in ids)

print("\n[7] 预设内模块名合法性")
for p in plugins:
    if p.get("group"):
        continue
    name = p.get("name") or ""
    check(f"模块名可解析: {p.get('id')}", name.startswith("@deepseek-ai/"), name)

print("\n[8] 精简不变量（防回胖）")
sk_cfg = (sk or {}).get("config", {})
check("关掉默认 skill 根（否则会继承几十个通用 skill）",
      sk_cfg.get("includeDefaultRoots") is False, str(sk_cfg.get("includeDefaultRoots")))
for must in ("tool-workflow", "workflow-ptc", "tool-subagent", "tool-subagent-fork",
             "tool-goal", "tool-jobs", "tool-web"):
    check(f"保留编排/长任务能力 {must}", must in flat, "已挂" if must in flat else "未挂")
persona = next((p for p in plugins if p.get("id") == "persona"), None)
prefix = (persona or {}).get("config", {}).get("prefix", "")
check("persona 不超过 600 字符（细节交给 skill）", 0 < len(prefix) < 600, f"{len(prefix)} 字符")
check("预设子行总数不超过 24", len(plugins) <= 24, f"{len(plugins)} 行")

print(f"\n结果：{checks - len(failures)} 通过 / {len(failures)} 失败")
sys.exit(0 if not failures else 1)
