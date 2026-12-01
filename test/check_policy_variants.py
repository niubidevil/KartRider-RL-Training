"""Recompute actual actions from the ONNX files of the controlled runs."""

import json
from pathlib import Path
import sys

import numpy as np
from onnx.reference import ReferenceEvaluator

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "training"))
from publication import latest_path

root = Path(sys.argv[1])
identities = set()
for variant in ("baseline", "32ms", "extended", "single96", "fiveheads"):
    base = latest_path(root / (variant + "-17"))
    model = ReferenceEvaluator(str(base / "policy.onnx"))
    metadata = json.loads((base / "policy.json").read_bytes())
    identity = metadata["policyProtocol"]["id"]
    assert identity not in identities
    identities.add(identity)
    for probe in metadata["probes"]:
        batch = np.asarray([probe["input"]], dtype=np.float32)
        logits = model.run(None, {"observation": batch})[0][0]
        np.testing.assert_allclose(logits, probe["logits"], rtol=0, atol=1e-5)
        heads = metadata.get("actionHeads")
        actual = [int(np.argmax(part)) for part in np.split(logits, np.cumsum(heads)[:-1])] if heads else int(np.argmax(logits))
        assert actual == probe["action"], (variant, actual, probe["action"])
print(f"Verified {len(identities)} distinct policy protocols and their ONNX actions.")
