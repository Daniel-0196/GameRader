# MaaFramework synthetic merge check

This is an optional offline test. All three cases use an in-memory row of three geometric tiles. No device, live game, network service, credentials or model are needed at runtime. No files or play reports are produced by the demo.

Run from the repository root with Node.js 22+ and a Python 3.12 virtual environment. The initial dependency installation uses PyPI. If the packages are already installed, only the last line is needed with `MAA_PYTHON` set to that interpreter.

```sh
venv="$(mktemp -d)"
python3.12 -m venv "$venv"
"$venv/bin/python" -m pip --isolated install --only-binary=:all: --index-url https://pypi.org/simple maafw==6.0.0 numpy==2.5.5 maaagentbinary==1.0.1 strenum==0.5.0
MAA_PYTHON="$venv/bin/python" node examples/maa/demo.mjs
```

The simulator supplies synthetic symbols to the Python fixture generator. Only the MaaFramework TemplateMatch results from the generated arrays enter the planner. A, B and C represent levels of one chain. A dot is empty and a question mark is unknown. The simulator uses the selected source and target, then the recognizer runs again. Each new plan requires a fresh observation, so adjacent reads of the same state are intentional.

| Scenario | Expected outcome |
| --- | --- |
| normal | AAB → .BB → ..C, two confirmed merges, then no candidate |
| occlude | AAB → .?B, unknown tile blocks verification |
| reverse | AAB → B.B, misplaced product blocks verification |

An assertion failure exits with an error. All timing, delivery, resource and screen-safety fields are synthetic. The test does not measure real board recognition, touch delivery, safety detection or continuous operation.
