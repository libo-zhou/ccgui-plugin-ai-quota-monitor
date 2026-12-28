/**
 * Local AI Token Usage Scanner & Aggregator
 * Uses TokenTracker when installed, otherwise reads legacy ledgers and native
 * Codex / Claude session logs without requiring SQLite or TokenTracker.
 */

const fs = require("fs");
const path = require("path");
const os = require("os");
const readline = require("readline");
const usageSummary = (() => { const module = { exports: {} };
function normalizeModelName(m) {
  const name = String(m || "unknown").trim();
  const slash = name.lastIndexOf("/");
  return slash >= 0 ? name.slice(slash + 1).trim() : name;
}

function formatTokens(tok) {
  const n = Number(tok || 0);
  if (n >= 1e9) return (n / 1e9).toFixed(1) + "B";
  if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1) + "k";
  return String(Math.round(n));
}

function formatCost(cost, unpricedTokens = 0, pricedTokens = 0) {
  if (unpricedTokens > 0 && !pricedTokens) return "未定价";
  return (unpricedTokens > 0 ? "≥" : "") + "$" + cost.toFixed(2);
}

function usageDay(date) {
  const pad = n => String(n).padStart(2, "0");
  return [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join("-");
}

// 配额和用量分别刷新，只能用用量自己的时间判断归属日。
function isCurrentUsage(stats, now = new Date()) {
  return Number.isFinite(stats?.fetchedAt) && stats.fetchedAt <= now.getTime()
    && usageDay(new Date(stats.fetchedAt)) === usageDay(now)
    && (!stats.asOfDay || stats.asOfDay === usageDay(now));
}

function summarizeUsage(scan, now = new Date()) {
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
  const allEntries = scan.entries.filter(e => Number.isFinite(e.ts) && e.ts >= 0 && e.ts < tomorrow);
  const unpricedModels = [...new Set(allEntries.filter(e => e.cost === null).map(e => e.model))];
  function empty(name) { return { name, tokens: 0, cost: 0, pricedTokens: 0, unpricedTokens: 0 }; }
  function add(target, entry) {
    target.tokens += entry.total;
    target.cost += entry.cost ?? 0;
    target[entry.cost === null ? "unpricedTokens" : "pricedTokens"] += entry.total;
  }
  function display(item, total) {
    return { ...item, tokensFormatted: formatTokens(item.tokens),
      costFormatted: formatCost(item.cost, item.unpricedTokens, item.pricedTokens),
      percent: total > 0 ? Number((item.tokens / total * 100).toFixed(1)) : 0 };
  }
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const weekStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (now.getDay() + 6) % 7).getTime();
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime();

  function aggregate(entries, startTs = 0) {
    const total = empty("全部"), providersMap = new Map(), modelsMap = new Map();
    let totalInput = 0, totalOutput = 0, totalCache = 0, totalCacheWrite = 0;
    for (const e of entries) {
      if (e.ts < startTs) continue;
      add(total, e);
      totalInput += e.input; totalOutput += e.output; totalCache += e.cache;
      totalCacheWrite += e.cacheWrite || 0;
      const engine = String(e.engine || "other").toUpperCase();
      if (!providersMap.has(engine)) providersMap.set(engine, { ...empty(engine), models: new Map() });
      const provider = providersMap.get(engine);
      add(provider, e);
      if (!provider.models.has(e.model)) provider.models.set(e.model, empty(e.model));
      add(provider.models.get(e.model), e);
      if (!modelsMap.has(e.model)) modelsMap.set(e.model, { ...empty(e.model), providers: new Set() });
      const model = modelsMap.get(e.model);
      add(model, e); model.providers.add(engine);
    }
    const allModels = [...modelsMap.values()].map(m => ({ ...display(m, total.tokens), providers: [...m.providers] }))
      .sort((a,b) => b.tokens - a.tokens);
    const providers = [...providersMap.values()].map(p => ({ ...display(p, total.tokens), modelCount: p.models.size,
      models: [...p.models.values()].map(m => display(m, p.tokens)).sort((a,b) => b.tokens - a.tokens) }))
      .sort((a,b) => b.tokens - a.tokens);
    providers.unshift({ ...display(total, total.tokens), isAll: true, modelCount: allModels.length, models: allModels });
    return { totalTokens: total.tokens, totalTokensFormatted: formatTokens(total.tokens),
      totalCost: total.cost, totalCostFormatted: formatCost(total.cost, total.unpricedTokens, total.pricedTokens),
      unpricedTokens: total.unpricedTokens, pricedTokens: total.pricedTokens,
      totalInput, totalOutput, totalCache, totalCacheWrite, totalModels: allModels.length,
      cacheHitRate: totalInput + totalCache > 0 ? Number((totalCache / (totalInput + totalCache) * 100).toFixed(1)) : 0,
      providers, allModels };
  }

  const heatmap = {};
  for (const e of allEntries) {
    const dayStr = usageDay(new Date(e.ts));
    if (!heatmap[dayStr]) heatmap[dayStr] = empty(dayStr);
    add(heatmap[dayStr], e);
    heatmap[dayStr].costFormatted = formatCost(heatmap[dayStr].cost, heatmap[dayStr].unpricedTokens, heatmap[dayStr].pricedTokens);
  }

  return {
    today: aggregate(allEntries, todayStart),
    week: aggregate(allEntries, weekStart),
    month: aggregate(allEntries, monthStart),
    all: aggregate(allEntries, 0),
    heatmap,
    source: scan.source,
    pricing: { ...scan.pricing, unpricedModels, aggregated: allEntries.some(e => e.aggregated) },
    warnings: scan.warnings,
    asOfDay: usageDay(now),
    fetchedAt: now.getTime()
  };
}

function validCount(n) {
  return Number.isSafeInteger(n) && n >= 0;
}

function hostEntry(row) {
  const ts = Date.parse(row.bucket + "T00:00:00");
  if (!Number.isFinite(ts) || usageDay(new Date(ts)) !== row.bucket ||
      ![row.input, row.output, row.cacheRead, row.cacheWrite].every(validCount) ||
      typeof row.engine !== "string" || typeof row.model !== "string") {
    throw new Error("宿主用量格式无效");
  }
  // 宿主已将缓存读写从 input 拆出，推理包含在 output 中。插件的输入栏含缓存写入。
  const input = row.input + row.cacheWrite;
  return { ts, aggregated: true, engine: row.engine, model: normalizeModelName(row.model), input,
    output: row.output, cache: row.cacheRead, cacheWrite: row.cacheWrite,
    total: input + row.output + row.cacheRead, cost: Number.isFinite(row.cost) && row.cost >= 0 ? row.cost : null };
}

async function readHostUsage(api, readSupplements, now = new Date(), isActive = () => true) {
  function checkActive() {
    if (!isActive()) throw new Error("用量刷新已取消");
  }
  const today = usageDay(now);
  await api.refresh();
  function query(from) {
    checkActive();
    return api.query({ from, to: today, bucket: "day" });
  }
  const head = await query(today);
  const history = head.firstDay && head.firstDay < today ? await query(head.firstDay) : head;
  checkActive();
  const entries = history.rows.map(hostEntry);
  const engines = new Set(entries.map(e => e.engine.toLowerCase()));
  const warnings = [];
  const pricing = { source: "ccgui" };
  try {
    const extra = await readSupplements();
    const supplemental = extra.entries.filter(e => !engines.has(e.engine.toLowerCase()));
    if (supplemental.some(e => !Number.isFinite(e.ts) || typeof e.model !== "string" ||
        ![e.input, e.output, e.cache, e.total, e.cacheWrite ?? 0].every(validCount) ||
        !(e.cost === null || (Number.isFinite(e.cost) && e.cost >= 0)))) {
      throw new Error("补充用量字段无效");
    }
    for (const entry of supplemental) entries.push(entry);
    if (extra.pricing) pricing.supplements = extra.pricing;
  } catch {
    warnings.push("TokenTracker 读取失败，仅显示 CC GUI 统计的用量。");
  }
  checkActive();
  return { entries, source: "ccgui", warnings, pricing };
}

module.exports = { normalizeModelName, formatCost, usageDay, isCurrentUsage, summarizeUsage, readHostUsage };

return module.exports; })();
const { normalizeModelName, summarizeUsage } = usageSummary;
const { loadPricing, estimateCost } = (() => { const module = { exports: {} };
const fs = require("fs");
const path = require("path");
const https = require("https");
const zlib = require("zlib");
const SNAPSHOT = {
  "verifiedAt": "2026-11-29",
  "sources": [
    "https://developers.openai.com/api/docs/pricing",
    "https://platform.claude.com/docs/en/about-claude/pricing"
  ],
  "models": {
    "openai/gpt-6.2-astra": {
      "provider": "openai",
      "cost": {
        "input": 8,
        "output": 40,
        "cache_read": 0.4,
        "cache_write": 10,
        "tiers": [
          {
            "input": 16,
            "output": 60,
            "cache_read": 0.8,
            "cache_write": 20,
            "tier": {
              "type": "context",
              "size": 272000
            }
          }
        ],
        "context_over_200k": {
          "input": 16,
          "output": 60,
          "cache_read": 0.8,
          "cache_write": 20
        }
      },
      "modes": {
        "fast": {
          "input": 16,
          "output": 80,
          "cache_read": 0.8,
          "cache_write": 20
        }
      }
    },
    "openai/gpt-6.2-sol": {
      "provider": "openai",
      "cost": {
        "input": 2,
        "output": 10,
        "cache_read": 0.1,
        "cache_write": 2.5,
        "tiers": [
          {
            "input": 4,
            "output": 15,
            "cache_read": 0.2,
            "cache_write": 5,
            "tier": {
              "type": "context",
              "size": 272000
            }
          }
        ],
        "context_over_200k": {
          "input": 4,
          "output": 15,
          "cache_read": 0.2,
          "cache_write": 5
        }
      },
      "modes": {
        "fast": {
          "input": 4,
          "output": 20,
          "cache_read": 0.2,
          "cache_write": 5
        }
      }
    },
    "openai/gpt-6-astra": {
      "provider": "openai",
      "cost": {
        "input": 10,
        "output": 50,
        "cache_read": 1,
        "cache_write": 12.5,
        "tiers": [
          {
            "input": 20,
            "output": 75,
            "cache_read": 2,
            "cache_write": 25,
            "tier": {
              "type": "context",
              "size": 272000
            }
          }
        ],
        "context_over_200k": {
          "input": 20,
          "output": 75,
          "cache_read": 2,
          "cache_write": 25
        }
      },
      "modes": {
        "fast": {
          "input": 20,
          "output": 100,
          "cache_read": 2,
          "cache_write": 25
        },
        "flex": {
          "input": 5,
          "output": 25,
          "cache_read": 0.5,
          "cache_write": 6.25
        },
        "ultrafast": {
          "input": 60,
          "output": 300,
          "cache_read": 6,
          "cache_write": 75
        }
      }
    },
    "openai/gpt-6.1-sol": {
      "provider": "openai",
      "cost": {
        "input": 2,
        "output": 10,
        "cache_read": 0.1,
        "cache_write": 2.5,
        "tiers": [
          {
            "input": 4,
            "output": 15,
            "cache_read": 0.2,
            "cache_write": 5,
            "tier": {
              "type": "context",
              "size": 272000
            }
          }
        ],
        "context_over_200k": {
          "input": 4,
          "output": 15,
          "cache_read": 0.2,
          "cache_write": 5
        }
      },
      "modes": {
        "fast": {
          "input": 4,
          "output": 20,
          "cache_read": 0.2,
          "cache_write": 5
        },
        "flex": {
          "input": 1,
          "output": 5,
          "cache_read": 0.05,
          "cache_write": 1.25
        },
        "ultrafast": {
          "input": 12,
          "output": 60,
          "cache_read": 0.6,
          "cache_write": 15
        }
      }
    },
    "openai/gpt-6.1-terra": {
      "provider": "openai",
      "cost": {
        "input": 1,
        "output": 5,
        "cache_read": 0.05,
        "cache_write": 1.25,
        "tiers": [
          {
            "input": 2,
            "output": 7.5,
            "cache_read": 0.1,
            "cache_write": 2.5,
            "tier": {
              "type": "context",
              "size": 272000
            }
          }
        ],
        "context_over_200k": {
          "input": 2,
          "output": 7.5,
          "cache_read": 0.1,
          "cache_write": 2.5
        }
      },
      "modes": {
        "fast": {
          "input": 2,
          "output": 10,
          "cache_read": 0.1,
          "cache_write": 2.5
        },
        "flex": {
          "input": 0.5,
          "output": 2.5,
          "cache_read": 0.025,
          "cache_write": 0.625
        }
      }
    },
    "openai/gpt-6-luna": {
      "provider": "openai",
      "cost": {
        "input": 0.1,
        "output": 0.5,
        "cache_read": 0.01,
        "cache_write": 0.125,
        "tiers": [
          {
            "input": 0.2,
            "output": 0.75,
            "cache_read": 0.02,
            "cache_write": 0.25,
            "tier": {
              "type": "context",
              "size": 272000
            }
          }
        ],
        "context_over_200k": {
          "input": 0.2,
          "output": 0.75,
          "cache_read": 0.02,
          "cache_write": 0.25
        }
      },
      "modes": {
        "fast": {
          "input": 0.2,
          "output": 1,
          "cache_read": 0.02,
          "cache_write": 0.25
        },
        "flex": {
          "input": 0.05,
          "output": 0.25,
          "cache_read": 0.005,
          "cache_write": 0.0625
        }
      }
    },
    "openai/gpt-6-sol": {
      "provider": "openai",
      "cost": {
        "input": 2,
        "output": 10,
        "cache_read": 0.2,
        "cache_write": 2.5,
        "tiers": [
          {
            "input": 4,
            "output": 15,
            "cache_read": 0.4,
            "cache_write": 5,
            "tier": {
              "type": "context",
              "size": 272000
            }
          }
        ],
        "context_over_200k": {
          "input": 4,
          "output": 15,
          "cache_read": 0.4,
          "cache_write": 5
        }
      },
      "modes": {
        "fast": {
          "input": 4,
          "output": 20,
          "cache_read": 0.4,
          "cache_write": 5
        },
        "flex": {
          "input": 1,
          "output": 5,
          "cache_read": 0.1,
          "cache_write": 1.25
        }
      }
    },
    "openai/gpt-5.6-sol": {
      "provider": "openai",
      "cost": {
        "input": 4,
        "output": 20,
        "cache_read": 0.4,
        "cache_write": 5,
        "tiers": [
          {
            "input": 8,
            "output": 30,
            "cache_read": 0.8,
            "cache_write": 10,
            "tier": {
              "type": "context",
              "size": 272000
            }
          }
        ],
        "context_over_200k": {
          "input": 8,
          "output": 30,
          "cache_read": 0.8,
          "cache_write": 10
        }
      },
      "modes": {
        "fast": {
          "input": 8,
          "output": 40,
          "cache_read": 0.8,
          "cache_write": 10
        },
        "flex": {
          "input": 2,
          "output": 10,
          "cache_read": 0.2,
          "cache_write": 2.5
        }
      }
    },
    "openai/gpt-5.6-terra": {
      "provider": "openai",
      "cost": {
        "input": 2,
        "output": 12,
        "cache_read": 0.2,
        "cache_write": 2.5,
        "tiers": [
          {
            "input": 4,
            "output": 18,
            "cache_read": 0.4,
            "cache_write": 5,
            "tier": {
              "type": "context",
              "size": 272000
            }
          }
        ],
        "context_over_200k": {
          "input": 4,
          "output": 18,
          "cache_read": 0.4,
          "cache_write": 5
        }
      },
      "modes": {
        "fast": {
          "input": 4,
          "output": 24,
          "cache_read": 0.4,
          "cache_write": 5
        },
        "flex": {
          "input": 1,
          "output": 6,
          "cache_read": 0.1,
          "cache_write": 1.25
        }
      }
    },
    "openai/gpt-5.6-luna": {
      "provider": "openai",
      "cost": {
        "input": 0.2,
        "output": 1.2,
        "cache_read": 0.02,
        "cache_write": 0.25,
        "tiers": [
          {
            "input": 0.4,
            "output": 1.8,
            "cache_read": 0.04,
            "cache_write": 0.5,
            "tier": {
              "type": "context",
              "size": 272000
            }
          }
        ],
        "context_over_200k": {
          "input": 0.4,
          "output": 1.8,
          "cache_read": 0.04,
          "cache_write": 0.5
        }
      },
      "modes": {
        "fast": {
          "input": 0.4,
          "output": 2.4,
          "cache_read": 0.04,
          "cache_write": 0.5
        },
        "flex": {
          "input": 0.1,
          "output": 0.6,
          "cache_read": 0.01,
          "cache_write": 0.125
        }
      }
    },
    "openai/gpt-5.5": {
      "provider": "openai",
      "cost": {
        "input": 5,
        "output": 30,
        "cache_read": 0.5,
        "tiers": [
          {
            "input": 10,
            "output": 45,
            "cache_read": 1,
            "tier": {
              "type": "context",
              "size": 272000
            }
          }
        ],
        "context_over_200k": {
          "input": 10,
          "output": 45,
          "cache_read": 1
        }
      },
      "modes": {
        "fast": {
          "input": 12.5,
          "output": 75,
          "cache_read": 1.25
        },
        "flex": {
          "input": 2.5,
          "output": 15,
          "cache_read": 0.25
        }
      }
    },
    "openai/gpt-5.5-pro": {
      "provider": "openai",
      "cost": {
        "input": 30,
        "output": 180,
        "tiers": [
          {
            "input": 60,
            "output": 270,
            "tier": {
              "type": "context",
              "size": 272000
            }
          }
        ],
        "context_over_200k": {
          "input": 60,
          "output": 270
        }
      },
      "modes": {}
    },
    "openai/gpt-5.4": {
      "provider": "openai",
      "cost": {
        "input": 2.5,
        "output": 15,
        "cache_read": 0.25,
        "tiers": [
          {
            "input": 5,
            "output": 22.5,
            "cache_read": 0.5,
            "tier": {
              "type": "context",
              "size": 272000
            }
          }
        ],
        "context_over_200k": {
          "input": 5,
          "output": 22.5,
          "cache_read": 0.5
        }
      },
      "modes": {
        "fast": {
          "input": 5,
          "output": 30,
          "cache_read": 0.5
        },
        "flex": {
          "input": 1.25,
          "output": 7.5,
          "cache_read": 0.125
        }
      }
    },
    "openai/gpt-5.4-pro": {
      "provider": "openai",
      "cost": {
        "input": 30,
        "output": 180,
        "tiers": [
          {
            "input": 60,
            "output": 270,
            "tier": {
              "type": "context",
              "size": 272000
            }
          }
        ],
        "context_over_200k": {
          "input": 60,
          "output": 270
        }
      },
      "modes": {}
    },
    "openai/gpt-5.4-mini": {
      "provider": "openai",
      "cost": {
        "input": 0.75,
        "output": 4.5,
        "cache_read": 0.075
      },
      "modes": {
        "fast": {
          "input": 1.5,
          "output": 9,
          "cache_read": 0.15
        },
        "flex": {
          "input": 0.375,
          "output": 2.25,
          "cache_read": 0.0375
        }
      }
    },
    "openai/gpt-5.4-nano": {
      "provider": "openai",
      "cost": {
        "input": 0.2,
        "output": 1.25,
        "cache_read": 0.02
      },
      "modes": {
        "flex": {
          "input": 0.1,
          "output": 0.625,
          "cache_read": 0.01
        }
      }
    },
    "openai/gpt-5.3-codex": {
      "provider": "openai",
      "cost": {
        "input": 1.75,
        "output": 14,
        "cache_read": 0.175
      },
      "modes": {
        "fast": {
          "input": 3.5,
          "output": 28,
          "cache_read": 0.35
        }
      }
    },
    "openai/gpt-5.2": {
      "provider": "openai",
      "cost": {
        "input": 1.75,
        "output": 14,
        "cache_read": 0.175
      },
      "modes": {
        "fast": {
          "input": 3.5,
          "output": 28,
          "cache_read": 0.35
        },
        "flex": {
          "input": 0.875,
          "output": 7,
          "cache_read": 0.0875
        }
      }
    },
    "openai/gpt-5.1": {
      "provider": "openai",
      "cost": {
        "input": 1.25,
        "output": 10,
        "cache_read": 0.125
      },
      "modes": {
        "fast": {
          "input": 2.5,
          "output": 20,
          "cache_read": 0.25
        },
        "flex": {
          "input": 0.625,
          "output": 5,
          "cache_read": 0.0625
        }
      }
    },
    "anthropic/claude-fable-5": {
      "provider": "anthropic",
      "cost": {
        "input": 10,
        "output": 50,
        "cache_read": 1,
        "cache_write": 12.5
      },
      "modes": {}
    },
    "anthropic/claude-sonnet-4-5": {
      "provider": "anthropic",
      "cost": {
        "input": 3,
        "output": 15,
        "cache_read": 0.3,
        "cache_write": 3.75
      },
      "modes": {}
    },
    "anthropic/claude-opus-4-8": {
      "provider": "anthropic",
      "cost": {
        "input": 5,
        "output": 25,
        "cache_read": 0.5,
        "cache_write": 6.25
      },
      "modes": {
        "fast": {
          "input": 10,
          "output": 50,
          "cache_read": 1,
          "cache_write": 12.5
        }
      }
    },
    "anthropic/claude-opus-4-5-20251101": {
      "provider": "anthropic",
      "cost": {
        "input": 5,
        "output": 25,
        "cache_read": 0.5,
        "cache_write": 6.25
      },
      "modes": {}
    },
    "anthropic/claude-opus-4-5": {
      "provider": "anthropic",
      "cost": {
        "input": 5,
        "output": 25,
        "cache_read": 0.5,
        "cache_write": 6.25
      },
      "modes": {}
    },
    "anthropic/claude-fable-5-1": {
      "provider": "anthropic",
      "cost": {
        "input": 10,
        "output": 50,
        "cache_read": 0.25,
        "cache_write": 12.5
      },
      "modes": {}
    },
    "anthropic/claude-fable-5-2": {
      "provider": "anthropic",
      "cost": {
        "input": 8,
        "output": 40,
        "cache_read": 0.2,
        "cache_write": 10
      },
      "modes": {
        "fast": {
          "input": 16,
          "output": 80,
          "cache_read": 0.4,
          "cache_write": 20
        }
      }
    },
    "anthropic/claude-haiku-4-5-20251001": {
      "provider": "anthropic",
      "cost": {
        "input": 1,
        "output": 5,
        "cache_read": 0.1,
        "cache_write": 1.25
      },
      "modes": {}
    },
    "anthropic/claude-sonnet-4-6": {
      "provider": "anthropic",
      "cost": {
        "input": 3,
        "output": 15,
        "cache_read": 0.3,
        "cache_write": 3.75
      },
      "modes": {}
    },
    "anthropic/claude-haiku-4-5": {
      "provider": "anthropic",
      "cost": {
        "input": 1,
        "output": 5,
        "cache_read": 0.1,
        "cache_write": 1.25
      },
      "modes": {}
    },
    "anthropic/claude-opus-4-6": {
      "provider": "anthropic",
      "cost": {
        "input": 5,
        "output": 25,
        "cache_read": 0.5,
        "cache_write": 6.25
      },
      "modes": {}
    },
    "anthropic/claude-sonnet-5-5": {
      "provider": "anthropic",
      "cost": {
        "input": 2,
        "output": 10,
        "cache_read": 0.1,
        "cache_write": 2.5
      },
      "modes": {}
    },
    "anthropic/claude-opus-5": {
      "provider": "anthropic",
      "cost": {
        "input": 5,
        "output": 25,
        "cache_read": 0.5,
        "cache_write": 6.25
      },
      "modes": {
        "fast": {
          "input": 10,
          "output": 50,
          "cache_read": 1,
          "cache_write": 12.5
        }
      }
    },
    "anthropic/claude-opus-5-5": {
      "provider": "anthropic",
      "cost": {
        "input": 4,
        "output": 20,
        "cache_read": 0.2,
        "cache_write": 5
      },
      "modes": {
        "fast": {
          "input": 8,
          "output": 40,
          "cache_read": 0.4,
          "cache_write": 10
        }
      }
    },
    "anthropic/claude-haiku-5-5": {
      "provider": "anthropic",
      "cost": {
        "input": 0.1,
        "output": 0.5,
        "cache_read": 0.01,
        "cache_write": 0.125,
        "tiers": [
          {
            "input": 0.5,
            "output": 2.5,
            "cache_read": 0.05,
            "cache_write": 0.625,
            "tier": {
              "type": "context",
              "size": 100000
            }
          }
        ]
      },
      "modes": {}
    },
    "anthropic/claude-opus-4-7": {
      "provider": "anthropic",
      "cost": {
        "input": 5,
        "output": 25,
        "cache_read": 0.5,
        "cache_write": 6.25
      },
      "modes": {}
    },
    "anthropic/claude-sonnet-4-5-20250929": {
      "provider": "anthropic",
      "cost": {
        "input": 3,
        "output": 15,
        "cache_read": 0.3,
        "cache_write": 3.75
      },
      "modes": {}
    },
    "anthropic/claude-sonnet-5": {
      "provider": "anthropic",
      "cost": {
        "input": 2,
        "output": 10,
        "cache_read": 0.2,
        "cache_write": 2.5
      },
      "modes": {}
    },
    "anthropic/claude-mythos-5-2": {
      "provider": "anthropic",
      "cost": {
        "input": 8,
        "output": 40,
        "cache_read": 0.2,
        "cache_write": 10
      },
      "modes": {
        "fast": {
          "input": 16,
          "output": 80,
          "cache_read": 0.4,
          "cache_write": 20
        }
      }
    },
    "anthropic/claude-mythos-5-1": {
      "provider": "anthropic",
      "cost": {
        "input": 10,
        "output": 50,
        "cache_read": 0.25,
        "cache_write": 12.5
      },
      "modes": {}
    },
    "anthropic/claude-mythos-5": {
      "provider": "anthropic",
      "cost": {
        "input": 10,
        "output": 50,
        "cache_read": 1,
        "cache_write": 12.5
      },
      "modes": {}
    }
  }
}
;
const PRICE_URL = "https://models.dev/api.json";
const CACHE_TTL = 24 * 60 * 60 * 1000;
const PROVIDERS = ["openai", "anthropic", "google", "deepseek", "zai", "zhipuai", "moonshotai", "xai", "minimax", "mistral"];
const validRate = n => typeof n === "number" && Number.isFinite(n) && n >= 0;

function cleanCost(value) {
  if (!value || !validRate(value.input) || !validRate(value.output)) return null;
  const result = { input: value.input, output: value.output };
  for (const key of ["cache_read", "cache_write"]) if (validRate(value[key])) result[key] = value[key];
  const tiers = (Array.isArray(value.tiers) ? value.tiers : []).flatMap(t => {
    const cost = cleanCost({ ...t, tiers: [] });
    return cost && t.tier?.type === "context" && validRate(t.tier.size)
      ? [{ ...cost, tier: { type: "context", size: t.tier.size } }] : [];
  });
  if (tiers.length) result.tiers = tiers.sort((a, b) => a.tier.size - b.tier.size);
  return result;
}

function parseCatalog(data) {
  const models = {};
  for (const provider of PROVIDERS) {
    for (const [id, model] of Object.entries(data?.[provider]?.models || {})) {
      const cost = cleanCost(model.cost);
      if (!cost) continue;
      const modes = {};
      for (const [mode, detail] of Object.entries(model.experimental?.modes || {})) {
        const modeCost = cleanCost(detail.cost);
        if (modeCost) modes[mode] = modeCost;
      }
      models[provider + "/" + id] = { provider, cost, modes };
    }
  }
  // Reject an error page, empty catalog or incompatible schema before replacing a good cache.
  if (!Object.keys(models).some(k => k.startsWith("openai/")) ||
      !Object.keys(models).some(k => k.startsWith("anthropic/"))) throw new Error("Invalid pricing catalog");
  return models;
}

function downloadCatalog() {
  return new Promise((resolve, reject) => {
    const request = https.get(PRICE_URL, { headers: { "User-Agent": "CCGUI-ai-quota-monitor/0.7.5", Accept: "application/json", "Accept-Encoding": "gzip" } }, response => {
      if (response.statusCode !== 200) { response.resume(); reject(new Error("Price HTTP " + response.statusCode)); return; }
      const body = response.headers["content-encoding"] === "gzip" ? response.pipe(zlib.createGunzip()) : response;
      const chunks = [];
      let length = 0;
      body.on("data", chunk => {
        length += chunk.length;
        if (length > 16 * 1024 * 1024) request.destroy(new Error("Pricing response too large"));
        else chunks.push(chunk);
      });
      response.on("error", reject);
      body.on("error", reject);
      body.on("end", () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch (err) { reject(err); }
      });
    });
    const deadline = setTimeout(() => request.destroy(new Error("Pricing request timed out")), 12000);
    request.on("close", () => clearTimeout(deadline));
    request.on("error", reject);
  });
}

async function loadPricing({ homeDir, forcePricing = false, fetchPrices = downloadCatalog, nowMs = Date.now() }) {
  const file = path.join(homeDir, ".ccgui-next", "plugin-data", "ai-quota-monitor", "pricing-v1.json");
  let cached, catalog, syncFailed = false, cacheWriteFailed = false;
  try {
    cached = JSON.parse(fs.readFileSync(file, "utf8"));
    catalog = parseCatalog(cached.data);
    if (!Number.isFinite(cached.fetchedAt) || cached.fetchedAt > nowMs) throw new Error("Invalid cache date");
  } catch (_) { cached = null; catalog = null; }
  if (forcePricing || !cached || nowMs - cached.fetchedAt >= CACHE_TTL) {
    try {
      const data = await fetchPrices();
      catalog = parseCatalog(data);
      cached = { fetchedAt: nowMs, data };
      const temporary = file + "." + process.pid + ".tmp";
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(temporary, JSON.stringify(cached), { mode: 0o600 });
        fs.renameSync(temporary, file);
      } catch (_) {
        cacheWriteFailed = true;
        try { fs.unlinkSync(temporary); } catch (_) {}
      }
    } catch (_) { syncFailed = true; }
  }
  return {
    models: { ...SNAPSHOT.models, ...(catalog || {}) },
    nowMs,
    info: {
      source: catalog ? "models.dev" : "bundled-official-snapshot",
      fetchedAt: cached?.fetchedAt || null,
      verifiedAt: SNAPSHOT.verifiedAt,
      syncFailed,
      cacheWriteFailed,
      notice: syncFailed ? (catalog ? "价格同步失败，暂用上次缓存。" : "价格同步失败，暂用已核验的内置价格。")
        : cacheWriteFailed ? "价格已同步，但缓存保存失败。" : "价格已同步，每 24 小时自动更新；手动刷新会立即同步。",
    },
  };
}

function resolvePrice(pricing, model) {
  const id = String(model || "").trim().toLowerCase();
  if (pricing.models[id]) return pricing.models[id];
  const bare = id.slice(id.lastIndexOf("/") + 1);
  const candidates = [bare, bare.replace(/-\d{8}$|-\d{4}-\d{2}-\d{2}$/, "")];
  if (!pricing.aliases) {
    pricing.aliases = new Map();
    for (const [key, value] of Object.entries(pricing.models)) {
      const alias = key.slice(key.indexOf("/") + 1);
      // A bare model name may be served by several providers. Keep the first
      // deterministic provider entry so users get a useful estimate instead
      // of "unpriced" whenever the source log omitted the provider prefix.
      if (!pricing.aliases.has(alias)) pricing.aliases.set(alias, value);
    }
  }
  for (const candidate of candidates) {
    if (pricing.aliases.has(candidate)) return pricing.aliases.get(candidate);
  }
  return null;
}

function estimateCost(pricing, entry) {
  const model = resolvePrice(pricing, entry.model);
  if (!model) return null;
  let rates = model.cost;
  // Hourly buckets do not retain per-request context sizes, so use base rates for them.
  if (!entry.aggregated || entry.contextTokens) {
    const context = entry.contextTokens || entry.input + entry.cache;
    for (const tier of rates.tiers || []) if (context > tier.tier.size) rates = tier;
  }
  const service = model.provider === "openai" && entry.serviceTier === "priority" ? "fast" : entry.serviceTier;
  if (service && !["default", "auto", "standard"].includes(service)) {
    // OpenAI publishes no fast price for these older models above 272K input.
    if (service === "fast" && /(?:^|\/)gpt-5\.[45]$/.test(entry.model) &&
        (entry.contextTokens || (!entry.aggregated && entry.input + entry.cache)) > 272000) return null;
    if (service === "ultrafast" && /(?:^|\/)gpt-6\.2-(astra|sol)$/.test(entry.model)) {
      const multiplier = (pricing.nowMs ?? Date.now()) < Date.parse("2027-03-01T08:00:00Z") ? 3 : 6;
      rates = Object.fromEntries(Object.entries(rates).filter(([k]) => k !== "tiers").map(([k,v]) => [k, typeof v === "number" ? v * multiplier : v]));
    } else {
      const mode = model.modes?.[service];
      if (!mode) return null;
      // Preserve the documented long-context multiplier when a mode only supplies base rates.
      rates = Object.fromEntries(["input", "output", "cache_read", "cache_write"].map(key => [key,
        validRate(mode[key]) && validRate(rates[key]) && model.cost[key] > 0
          ? mode[key] * rates[key] / model.cost[key] : mode[key]]));
    }
  }
  const write = entry.cacheWrite || 0, longWrite = entry.cacheWriteLong || 0;
  if (longWrite > write || write > entry.input) return null;
  const components = [[Math.max(0, entry.input - write), rates.input], [entry.output, rates.output],
    [entry.cache, rates.cache_read], [Math.max(0, write - longWrite), rates.cache_write]];
  // Anthropic 1h = 2x base input; OpenAI 12h = 2x its 30m write rate.
  components.push([longWrite, model.provider === "anthropic" ? rates.input * 2
    : model.provider === "openai" && validRate(rates.cache_write) ? rates.cache_write * 2 : undefined]);
  let cost = 0;
  for (const [tokens, rate] of components) {
    if (!tokens) continue;
    if (!validRate(rate)) return null;
    cost += tokens * rate / 1e6;
  }
  return model.provider === "anthropic" && entry.inferenceGeo === "us" ? cost * 1.1 : cost;
}

const { formatCost } = usageSummary;

module.exports = { loadPricing, estimateCost, formatCost, parseCatalog, resolvePrice };

return module.exports; })();

async function syncTokenTracker(home) {
  const syncFile = path.join(home, ".tokentracker", "tracker", "app", "src", "commands", "sync.js");
  if (!fs.existsSync(syncFile)) return;

  const throttlePath = path.join(home, ".tokentracker", "tracker", "sync.throttle");
  const now = Date.now();
  let lastSync = 0;
  try {
    lastSync = Number(fs.readFileSync(throttlePath, "utf8")) || 0;
  } catch (_) {}

  // 3 秒防抖，避免插件并发或连续快速点击时重复同步
  if (now - lastSync < 3000) return;

  try {
    try { fs.writeFileSync(throttlePath, String(now), "utf8"); } catch (_) {}
    const { cmdSync } = require(syncFile);
    await cmdSync(["--auto"], { env: process.env });
  } catch (_) {
    // 即使同步锁占用或失败，依然能降级读取最新已有的 core.json
  }
}

const HOST_ENGINES = new Set(["codex", "claude", "pi", "omp"]);

async function scanTokenTrackerBuckets(home, supplementsOnly = false) {
  const ttBase = path.join(home, ".tokentracker", "tracker", "cursor-store-v2", "generations");
  const syncFile = path.join(home, ".tokentracker", "tracker", "app", "src", "commands", "sync.js");
  if (!fs.existsSync(ttBase) && !fs.existsSync(syncFile)) return null;

  // 宿主已负责增量扫描，其他工具只读 TokenTracker 已落盘的统计。
  if (!supplementsOnly) await syncTokenTracker(home);

  if (!fs.existsSync(ttBase)) return null;

  try {
    const dirs = fs.readdirSync(ttBase)
      .filter(d => d.startsWith("gen-"))
      .sort((a, b) => {
        const tsA = Number(a.split("-")[1]) || 0;
        const tsB = Number(b.split("-")[1]) || 0;
        return tsA - tsB;
      });
    if (!dirs.length) return null;

    let corePath = null;
    for (let i = dirs.length - 1; i >= 0; i--) {
      const d = path.join(ttBase, dirs[i]);
      const candidates = ["core-v3.json", "core-v2.json", "core.json"];
      for (const c of candidates) {
        const p = path.join(d, c);
        if (fs.existsSync(p)) {
          corePath = p;
          break;
        }
      }
      if (!corePath) {
        try {
          const match = fs.readdirSync(d).find(f => f.startsWith("core") && f.endsWith(".json"));
          if (match) corePath = path.join(d, match);
        } catch (_) {}
      }
      if (corePath) break;
    }

    if (!corePath) return null;

    const core = JSON.parse(fs.readFileSync(corePath, "utf8"));
    const buckets = core.hourly?.buckets;
    if (!buckets || typeof buckets !== "object" || !Object.keys(buckets).length) return null;

    const entries = [];
    for (const [key, bucket] of Object.entries(buckets)) {
      const [engine, model, timestamp] = key.split("|");
      if (supplementsOnly && HOST_ENGINES.has(engine.toLowerCase())) continue;
      const t = bucket.totals || {};
      const ts = Date.parse(timestamp);
      if (!Number.isFinite(ts)) continue;
      // TokenTracker excludes both cache reads and writes from input_tokens.
      const parts = trackerPricingParts(t, engine);
      const cacheWrite = tokenNumber(t.cache_creation_input_tokens ?? t.cache_write_input_tokens);
      const input = tokenNumber(t.input_tokens) + cacheWrite;
      const output = trackerOutput(t, engine);
      const cache = tokenNumber(t.cached_input_tokens);
      entries.push({ ts, engine: engine || "other", model: normalizeModelName(model), pricingModel: model,
        input, output, cache, cacheWrite, aggregated: true, pricingParts: parts,
        total: tokenNumber(t.total_tokens) || input + output + cache });
    }
    return entries.length ? { entries, source: "tokentracker-plus-live", warnings: [] } : null;
  } catch (err) {
    if (supplementsOnly) throw new Error("无法读取 TokenTracker 用量");
    return null;
  }
}

function tokenNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function trackerOutput(row, engine, prefix = "") {
  const folded = ["codex", "acode", "every-code", "omo", "cline", "muse"].includes(engine);
  return tokenNumber(row[prefix + "output_tokens"]) + (folded ? 0 : tokenNumber(row[prefix + "reasoning_output_tokens"]));
}

// These columns describe overlapping subsets, not additional token volume.
// Split them into disjoint standard/fast/ultrafast and short/long groups.
function trackerPricingParts(row, engine) {
  const vector = prefix => [tokenNumber(row[prefix + "input_tokens"]), trackerOutput(row, engine, prefix),
    tokenNumber(row[prefix + "cached_input_tokens"]),
    tokenNumber(row[prefix + "cache_creation_input_tokens"] ?? row[prefix + "cache_write_input_tokens"])];
  const total = vector(""), long = vector("long_context_");
  const fast = vector("priority_"), fastLong = vector("priority_long_context_");
  const ultra = vector("ultrafast_"), ultraLong = vector("ultrafast_long_context_");
  const minus = (a, b) => a.map((n,i) => n - b[i]);
  const standardLong = minus(minus(long, fastLong), ultraLong);
  const fastShort = minus(fast, fastLong), ultraShort = minus(ultra, ultraLong);
  const standardShort = minus(minus(minus(total, long), fastShort), ultraShort);
  const groups = [[standardShort, undefined, false], [standardLong, undefined, true],
    [fastShort, "fast", false], [fastLong, "fast", true], [ultraShort, "ultrafast", false], [ultraLong, "ultrafast", true]];
  if (groups.some(([v]) => v.some(n => n < 0))) return null;
  return groups.filter(([v]) => v.some(n => n > 0)).map(([v, serviceTier, isLong]) => ({
    input: v[0] + v[3], output: v[1], cache: v[2], cacheWrite: v[3], serviceTier,
    aggregated: true, contextTokens: isLong ? 272001 : undefined,
  }));
}

function codexCounters(usage) {
  return ["input_tokens", "output_tokens", "cached_input_tokens", "cache_write_input_tokens"].map(k => tokenNumber(usage?.[k]));
}

function sessionKey(engine, id) {
  return JSON.stringify([engine, id]);
}

async function scanNativeSessions(home, env, indexedFiles, warnings) {
  const files = new Map();
  function addFile(file, engine, sessionId) {
    if (!file.endsWith(".jsonl")) return;
    try {
      files.set(fs.realpathSync(file), { engine, sessionId });
    } catch (err) {
      if (err.code !== "ENOENT") warnings.add("部分本地会话文件无法读取，统计可能不完整。");
    }
  }
  function walk(dir, engine) {
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(file, engine);
        else if (entry.isFile()) addFile(file, engine);
      }
    } catch (err) {
      if (err.code !== "ENOENT") warnings.add("部分本地会话目录无法读取，统计可能不完整。");
    }
  }
  const codexHome = env.CODEX_HOME || path.join(home, ".codex");
  walk(path.join(codexHome, "sessions"), "codex");
  walk(path.join(codexHome, "archived_sessions"), "codex");
  walk(path.join(env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"), "projects"), "claude");
  for (const file of indexedFiles) addFile(file.file_path, file.engine, file.session_id);

  const entries = [];
  const coveredSessions = new Set();
  const seen = new Set();
  for (const [file, metadata] of files) {
    let id = metadata.sessionId || path.basename(file, ".jsonl");
    let model = "unknown";
    let previous = [0, 0, 0, 0];
    let serviceTier;
    const input = fs.createReadStream(file, { encoding: "utf8" });
    const lines = readline.createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        let record;
        try { record = JSON.parse(line); } catch (_) { continue; } // Includes an unfinished live tail.
        if (!record || typeof record !== "object") continue;
        const payload = record.payload || {};
        let usage, keys, counters, cacheWriteLong = 0, requestTier, inferenceGeo;
        if (metadata.engine === "codex") {
          if (record.type === "session_meta") { id = payload.id || id; continue; }
          if (record.type === "turn_context") {
            model = payload.model || model;
            serviceTier = payload.service_tier;
            continue;
          }
          if (record.type === "token_usage_record" && payload.usage) {
            usage = payload.usage;
            model = payload.model || model;
            requestTier = payload.service_tier || usage.service_tier;
            cacheWriteLong = tokenNumber(usage.cache_creation?.ephemeral_12h_input_tokens);
            const cumulative = payload.thread_token_usage;
            if (cumulative) previous = codexCounters(cumulative);
            keys = ["codex:response:" + (payload.response_id || JSON.stringify([id, record.timestamp, usage]))];
            if (cumulative) keys.push("codex:total:" + JSON.stringify([id, ...previous]));
            counters = codexCounters(usage);
          } else if (record.type === "event_msg" && payload.type === "token_count" && payload.info) {
            const info = payload.info;
            if (info.total_token_usage) {
              const total = codexCounters(info.total_token_usage);
              keys = ["codex:total:" + JSON.stringify([id, ...total])];
              const reset = total.some((n, i) => n < previous[i]);
              counters = reset ? codexCounters(info.last_token_usage || info.total_token_usage)
                : total.map((n, i) => n - previous[i]);
              previous = total;
            } else if (info.last_token_usage) {
              counters = codexCounters(info.last_token_usage);
              keys = ["codex:last:" + JSON.stringify([id, record.timestamp, ...counters])];
            }
          }
          if (!counters) continue;
          // Cached input is already included in Codex input_tokens; reasoning is in output_tokens.
          counters = [Math.max(0, counters[0] - counters[2]), counters[1], counters[2], counters[3]];
        } else {
          const message = record.message;
          if (message?.role !== "assistant" || !message.usage) continue;
          id = record.sessionId || id;
          model = message.model || "unknown";
          usage = message.usage;
          counters = [tokenNumber(usage.input_tokens) + tokenNumber(usage.cache_creation_input_tokens),
            tokenNumber(usage.output_tokens), tokenNumber(usage.cache_read_input_tokens),
            tokenNumber(usage.cache_creation_input_tokens)];
          cacheWriteLong = tokenNumber(usage.cache_creation?.ephemeral_1h_input_tokens);
          requestTier = usage.speed || message.speed || record.speed || usage.service_tier;
          inferenceGeo = usage.inference_geo;
          // Claude may store the same assistant usage on multiple content blocks.
          keys = ["claude:" + JSON.stringify([id, message.id || record.uuid || record.timestamp, record.requestId])];
        }
        const ts = typeof record.timestamp === "number" ? record.timestamp : Date.parse(record.timestamp);
        if (!Number.isFinite(ts) || !counters || counters[0] + counters[1] + counters[2] <= 0) continue;
        coveredSessions.add(sessionKey(metadata.engine, id));
        if (keys.some(key => seen.has(key))) continue;
        keys.forEach(key => seen.add(key));
        entries.push({ ts, engine: metadata.engine, sessionId: id, model: normalizeModelName(model), pricingModel: model,
          cacheWrite: counters[3], cacheWriteLong, serviceTier: requestTier || serviceTier, inferenceGeo,
          input: counters[0], output: counters[1], cache: counters[2], total: counters[0] + counters[1] + counters[2] });
      }
    } catch (_) {
      warnings.add("部分本地会话文件无法读取，统计可能不完整。");
    } finally {
      lines.close();
      input.destroy();
    }
  }
  return { entries, coveredSessions };
}

// ── Fallback Scanner (app.db + native session files) ─────────────────────────
async function scanFallback(home, env) {
  let allEntries = [];
  const knownSessions = new Set();
  const indexedFiles = [];
  const warnings = new Set();
  let sqlite;
  try { sqlite = require("node:sqlite"); } catch (_) { /* Native logs also work on Node 20. */ }
  const appDbPath = path.join(home, ".ccgui-next", "app.db");

  if (sqlite && fs.existsSync(appDbPath)) {
    let db;
    try {
      db = new sqlite.DatabaseSync(appDbPath, { readOnly: true });
      if (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sessions'").get()) {
        indexedFiles.push(...db.prepare("SELECT engine, session_id, file_path FROM sessions WHERE engine IN ('codex', 'claude')").all());
      }
      const tblList = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('usage_ledger', 'usage_ledger_legacy')").all();
      for (const t of tblList) {
        try {
          const rows = db.prepare(`
            SELECT ts, engine, model, session_id, input_tokens, output_tokens, cache_read, cache_write
            FROM ${t.name}
          `).all();
          for (const r of rows) {
            const rowKey = `${r.session_id || ""}_${r.ts}_${r.engine}_${r.model}`;
            if (knownSessions.has(rowKey)) continue;
            knownSessions.add(rowKey);
            const inp = Number(r.input_tokens || 0);
            const out = Number(r.output_tokens || 0);
            const cache = Number(r.cache_read || 0);
            allEntries.push({
              ts: Number(r.ts),
              engine: (r.engine || "other").toLowerCase(),
              sessionId: r.session_id,
              model: normalizeModelName(r.model), pricingModel: r.model,
              input: inp,
              output: out,
              cache: cache,
              total: inp + out + cache,
              cacheWrite: tokenNumber(r.cache_write)
            });
          }
        } catch (_) { warnings.add("旧版用量记录读取失败，已尝试读取本地会话日志。"); }
      }
    } catch (_) { warnings.add("本地用量数据库读取失败，已尝试读取会话日志。"); }
    finally { if (db) db.close(); }
  }

  const usageStatsDbPath = path.join(home, ".ccgui-next", "usage-stats.db");
  if (sqlite && fs.existsSync(usageStatsDbPath)) {
    let sdb;
    try {
      sdb = new sqlite.DatabaseSync(usageStatsDbPath, { readOnly: true });
      const sTblList = sdb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = 'events'").all();
      if (sTblList.length > 0) {
        const rows = sdb.prepare(`
          SELECT ts_ms, engine, model, session_id, input, output, cache_read, cache_write
          FROM events
        `).all();
        for (const r of rows) {
          const rowKey = `${r.session_id || ""}_${r.ts_ms}_${r.engine}_${r.model}`;
          if (knownSessions.has(rowKey)) continue;
          knownSessions.add(rowKey);
          const inp = Number(r.input || 0);
          const out = Number(r.output || 0);
          const cache = Number(r.cache_read || 0);
          allEntries.push({
            ts: Number(r.ts_ms),
            engine: (r.engine || "other").toLowerCase(),
            sessionId: r.session_id,
            model: normalizeModelName(r.model), pricingModel: r.model,
            input: inp,
            output: out,
            cache: cache,
            total: inp + out + cache,
            cacheWrite: tokenNumber(r.cache_write)
          });
        }
      }
    } catch (_) { warnings.add("旧版用量数据库读取失败，已尝试读取本地会话日志。"); }
    finally { if (sdb) sdb.close(); }
  }

  const native = await scanNativeSessions(home, env, indexedFiles, warnings);
  // Native logs are authoritative for sessions they cover; retain legacy-only sessions.
  allEntries = allEntries.filter(entry => !native.coveredSessions.has(sessionKey(entry.engine, entry.sessionId)));
  allEntries.push(...native.entries);
  return { entries: allEntries, source: native.entries.length ? "local-native-and-appdb-scan" : "local-appdb-scan", warnings: [...warnings] };
}

function priceUsage(scan, pricing) {
  const allEntries = scan.entries.map(e => {
    const parts = e.pricingParts === undefined ? [e] : e.pricingParts;
    const costs = parts?.map(part => estimateCost(pricing, { ...part, model: e.pricingModel || e.model }));
    const cost = !costs?.length || costs.some(value => value === null) ? null : costs.reduce((a,b) => a+b, 0);
    return { ...e, cost };
  });
  return { ...scan, entries: allEntries, pricing: pricing.info };
}

async function runScan({ homeDir = os.homedir(), env = process.env, forcePricing = false, fetchPrices, nowMs, supplementsOnly = false } = {}) {
  if (supplementsOnly) {
    const scan = await scanTokenTrackerBuckets(homeDir, true);
    if (!scan) return { entries: [] };
    const pricing = await loadPricing({ homeDir, forcePricing, fetchPrices, nowMs });
    const priced = priceUsage(scan, pricing);
    // 跨进程只传汇总字段，不传价格拆分、项目路径或会话标识。
    const entries = priced.entries.map(({ ts, engine, model, input, output, cache, cacheWrite, total, cost }) =>
      ({ ts, engine, model, input, output, cache, cacheWrite, total, cost }));
    return { entries, pricing: priced.pricing };
  }
  const [pricing, scan] = await Promise.all([
    loadPricing({ homeDir, forcePricing, fetchPrices, nowMs }),
    (async () => await scanTokenTrackerBuckets(homeDir) || await scanFallback(homeDir, env))(),
  ]);
  return summarizeUsage(priceUsage(scan, pricing));
}

if (require.main === module) {
  runScan().then((res) => {
    process.stdout.write(JSON.stringify(res));
  }).catch((err) => {
    process.stdout.write(JSON.stringify({ error: err.message }));
  });
} else {
  module.exports = { runScan, usageTransfer: (() => { const module = { exports: {} };
const { randomUUID } = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const { gzipSync } = require("node:zlib");

// 36 KiB 编码成 48 KiB Base64，为宿主的 64 KiB stdout 上限预留空间。
const CHUNK_BYTES = 36 * 1024;
const MAX_USAGE_BYTES = 16 * 1024 * 1024;
const TRANSFER_TTL_MS = 60 * 60 * 1000;
const TRANSFER_ID = /^[a-f0-9-]{36}$/;

function transferDirectory(homeDir) {
  return path.join(homeDir, ".ccgui-next", "plugin-data", "ai-quota-monitor", "usage-transfer");
}

function transferFile(homeDir, id) {
  if (!TRANSFER_ID.test(id)) throw new Error("无效的用量传输 ID");
  return path.join(transferDirectory(homeDir), `${id}.bin`);
}

async function remove(homeDir, id) {
  await fs.rm(transferFile(homeDir, id), { force: true });
}

async function pruneExpiredTransfers(directory) {
  const cutoff = Date.now() - TRANSFER_TTL_MS;
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".bin") || !TRANSFER_ID.test(entry.name.slice(0, -4))) continue;
    const file = path.join(directory, entry.name);
    // 另一个窗口可能已经删掉了同一文件。
    const info = await fs.stat(file).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    if (info && info.mtimeMs < cutoff) await fs.rm(file, { force: true });
  }
}

async function start(homeDir, stats, compress) {
  const json = Buffer.from(JSON.stringify(stats));
  if (json.length > MAX_USAGE_BYTES) throw new Error("用量统计结果超过传输上限");
  const bytes = compress ? gzipSync(json) : json;
  if (bytes.length > MAX_USAGE_BYTES) throw new Error("用量统计结果超过传输上限");
  const response = { encoding: compress ? "gzip" : "utf8", size: bytes.length,
    chunk: bytes.subarray(0, CHUNK_BYTES).toString("base64") };
  if (bytes.length <= CHUNK_BYTES) return response;

  const directory = transferDirectory(homeDir);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  await pruneExpiredTransfers(directory);
  const id = randomUUID();
  await fs.writeFile(transferFile(homeDir, id), bytes, { flag: "wx", mode: 0o600 });
  return { ...response, id };
}

async function read(homeDir, id, offset) {
  if (!Number.isSafeInteger(offset) || offset < CHUNK_BYTES || offset % CHUNK_BYTES !== 0) {
    throw new Error("无效的用量分段位置");
  }
  const file = transferFile(homeDir, id);
  if (!(await fs.lstat(file)).isFile()) throw new Error("无效的用量分段文件");
  const handle = await fs.open(file, "r");
  try {
    const { size } = await handle.stat();
    if (offset >= size) throw new Error("无效的用量分段位置");
    const chunk = Buffer.alloc(Math.min(CHUNK_BYTES, size - offset));
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
    if (bytesRead !== chunk.length) throw new Error("用量分段读取不完整");
    return { offset, chunk: chunk.toString("base64") };
  } finally {
    await handle.close();
  }
}

module.exports = { start, read, remove };

return module.exports; })() };
}
