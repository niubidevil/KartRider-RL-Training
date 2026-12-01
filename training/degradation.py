"""Compare development probes with the best previously verified probe."""


def check_degradation(previous, race, margin):
    reference = previous.get("reference")
    failures = previous.get("consecutive", 0)
    if race["outcome"] == "finished":
        sample = {key: race[key] for key in ("timeMs", "crashes")}
        if reference is None or (sample["crashes"] <= reference["crashes"] and sample["timeMs"] < reference["timeMs"]):
            return {"reference": sample, "consecutive": 0}
        worse = sample["crashes"] > reference["crashes"] or sample["timeMs"] > reference["timeMs"] + margin
    else:
        worse = reference is not None
    return {"reference": reference, "consecutive": failures + 1 if worse else 0}
