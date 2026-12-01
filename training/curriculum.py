"""Versioned course stages and their development gate."""

PHASES = {"formal": (100, 1.0), "foundation": (25, 1.0), "refinement": (75, 0.25), "drill": (0, 1.0)}
VERSION = "course-v1"


def course_plan(phase, focus=None, flying=False):
    if phase is None:
        return None
    formal, auxiliary = PHASES[phase]
    return {"version": VERSION, "phase": phase, "formalPercent": formal, "auxiliaryScale": auxiliary, "focus": focus,
            **({"flying": flying} if phase == "drill" else {})}


def practice_for(course, random):
    if course is None or course["formalPercent"] == 100 or int(random.integers(100)) < course["formalPercent"]:
        return None
    kind = {"refinement": "focus", "drill": "drill"}.get(course["phase"], "mid")
    options = {"kind": kind,
               "seed": int(random.integers(2**32))}
    if course.get("flying"):
        options["flying"] = True
    if course["focus"] is not None:
        options["section"] = course["focus"]
    return options


def development_gate(standard, debug):
    official = standard["outcome"] == "finished"
    good = sum(race["outcome"] == "finished" for race in debug)
    return {"ready": official and good >= 4 and len(debug) == 5, "standardFinished": official,
            "debugFinished": good, "debugTotal": len(debug)}
