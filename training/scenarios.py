"""Read the frozen set shared by the training and driving processes."""

from hashlib import sha256
import json
from pathlib import Path

DEFINITION = json.loads((Path(__file__).resolve().parents[1] / "web-sim/race-scenarios.json").read_bytes())
VERSION = DEFINITION["version"]
STANDARD = DEFINITION["standard"]["id"]
CRUISE = DEFINITION["cruise"]
SCENARIO_HASH = sha256(json.dumps(DEFINITION, separators=(",", ":"), sort_keys=True).encode("ascii")).hexdigest()
DEBUG = tuple(f"debug-{pattern['id']}-{ticks}-v1"
              for pattern, ticks in zip(DEFINITION["patterns"], DEFINITION["debugHoldTicks"], strict=True))
QUALIFICATION = tuple(f"qual-{pattern['id']}-{ticks}-v1" for pattern in DEFINITION["patterns"]
                      for ticks in DEFINITION["qualificationHoldTicks"])
SCORING = "paired-finish-v1"
MARGIN_MS = 50


def evaluation_identity(race, policy):
    definition = {"raceId": race["id"], "policyId": policy["id"], "scenarioSetHash": SCENARIO_HASH,
                  "scoringRule": SCORING, "marginMs": MARGIN_MS}
    digest = sha256(json.dumps(definition, separators=(",", ":")).encode("ascii")).hexdigest()
    return {"id": "evaluation:v1:" + digest, "definition": definition}
