# Usability test records (SPEC §5.4)

> The first guard session is recorded in Phase 3. Admin sessions start once Phase 2 is done.

## Pass criteria

- **Guards:** at least 5 real guards with different reading levels, on a low-end Android phone. Without help, each must clock in, tick a patrol, read their pay and find SOS within 2 minutes.
- **Admins:** a person with basic computer skills, without help, must add a site, add a guard with a salary, and schedule a week of shifts in under 10 minutes.

## Sessions

| Date | Phase | Tester (anonymised) | Reading level | Phone | Task | Time | Passed? | What confused them | Fix |
| ---- | ----- | ------------------- | ------------- | ----- | ---- | ---- | ------- | ------------------ | --- |
|      |       |                     |               |       |      |      |         |                    |     |

## Phase 3 guard session — how to run it (founder)

**You need:** the low-end Android phone with the **pilot** APK installed (RUNBOOK §2.2), the API online, 5 guards, a site drawn around where you test, and a shift for each guard starting within the hour. Do not help unless a guard is stuck for over 1 minute (write down where).

Before each guard: admin → their profile → **Send the app → Make a code**. Hand them the phone after a fresh install (or **Unlink phone** first).

| #   | Task (say only this)                                                                      | Watch for                                                                                        | Target  |
| --- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ------- |
| 1   | "Set up the app with this code."                                                          | Finds their language? Understands the photo consent? PIN typed twice?                            | < 3 min |
| 2   | "Start work."                                                                             | Finds the big button? Waits for GPS? Follows the face steps (look straight, then the challenge)? | < 2 min |
| 3   | "Where do you work tomorrow?"                                                             | Finds **My Shifts**                                                                              | < 1 min |
| 4   | "You need help. Call your boss."                                                          | Finds **Help**                                                                                   | < 1 min |
| 5   | Put the phone in **airplane mode**. "Finish work."                                        | Understands "Saved on your phone. It will send when there is signal."                            | < 2 min |
| 6   | Airplane mode off. "Did it send?"                                                         | Sees "All sent ✓"                                                                                | < 1 min |
| 7   | "You are in danger. What do you do?" (tell them it is a test; an SOS will really be sent) | Finds SOS, holds 2 seconds                                                                       | < 1 min |
| 8   | Press 🔊 on any screen. "Is the voice clear?"                                             | Krio users hear English (D-037) — note how they feel about it                                    | —       |

Patrol ticking and pay are not built yet (Phases 5 and 8), so they are not tested now.

**After the session:** add one row per guard per task to the table above (anonymise: "Guard A, reads a little"). In admin, check each guard's **Clock-ins**: photo present, clock-out shows "Sent later (no signal)", and note any **Check** reasons.
