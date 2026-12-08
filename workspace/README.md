# workspace/ - споделена памет на екипа

Агентите не си говорят директно. Те четат и пишат тук, а orchestrator-ът (главната сесия)
координира. Всичко е версионируемо в git → пълна проследимост.

```
workspace/
  tasks/        # <id>.json - една задача на файл
  specs/        # product-manager output
  architecture/ # solution-architect output (ADR, DB schema, API contracts)
  design/       # web-designer output (design tokens, wireframes, mockups, UX flows)
  reviews/      # qa-reviewer + security-auditor доклади (PASS/FAIL)
  memory/       # decisions.md - траен log на ключови решения
```

## Правила
- Само orchestrator-ът променя `status` и `assigned_to` в task файловете.
- Всеки агент пише изхода си на договореното място и връща пътя на orchestrator-а.
- Ключови решения (избор на технология, промяна на контракт) → ред в `memory/decisions.md`.
