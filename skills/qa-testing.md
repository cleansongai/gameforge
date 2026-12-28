---
name: qa-testing
description: Reviewing and testing a game build.
---
- Static pass: run check_project; read every module; verify each import name exists in the target; every config/text key used exists; no undefined variables; event listeners removed on scene exit.
- Flow pass (trace in code): boot -> title -> play -> pause -> resume -> lose -> retry -> win. Each transition must exist and be reachable by keyboard.
- Spec pass: compare behaviour to design/*.md acceptance tests.
- Bug report: title, severity (blocker/major/minor), steps, expected, actual, file:line, suggested fix.
- Fix it yourself if it is one or two lines and clearly correct; otherwise file it and tell the CoS which role should fix it.
