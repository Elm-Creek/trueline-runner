"""pytest plugin loaded for every check run (`-p trueline_pytest`).

Calls into the code under test cross a process boundary, so a single
example can be slow for reasons that have nothing to do with the code.
Hypothesis's per-example deadline would turn that into a failure.
"""
try:
    from hypothesis import HealthCheck, settings

    settings.register_profile(
        "trueline", deadline=None, suppress_health_check=[HealthCheck.too_slow]
    )
    settings.load_profile("trueline")
except ImportError:
    pass
