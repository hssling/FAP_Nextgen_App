# FAIMER reflection study workspace

The Admin Dashboard has a **Research Export** section for the 77 mentees in the updated FAIMER roster. Study tags are stored in research-only tables and do not change `teacher_student_mappings` or any app assignment.

## Cohort review

- The roster lists the five former Dr. Nalini rows under Dr. Soumya K, per the corrected allotment.
- App profiles are matched by exact normalized name, then by a unique order-independent name-token/alias match, then by a unique roll/registration number. Ambiguous names and roll numbers stay unresolved.
- The admin can resolve those rows from the full active student profile picker, which shows the app registration/username alongside each name.
- The current active app mentor is shown beside the roster mentor. Per the administrator's confirmation that the pairs were manually assigned with the name/order issues in mind, the study pairing snapshot follows the current app assignment, even when the source roster shows a different mentor. No app mapping is changed.
- The live mapping review found all five former Nalini roster mentees assigned to Dr. Soumya K. It found one reversed student-name order and three roster/app mentor differences among the uniquely name-matched rows. The panel flags those differences for visibility, and requires manual selection only for unresolved or ambiguous student identities.
- Selecting **Tag verified pairs** creates a stable student code, tags the mentee and their existing active mentor, and backfills submission/grade timeline events where timestamps already exist.
- Participant tags can be withdrawn or restored. Withdrawing a mentee stops new study events and excludes their reflections from the active export.

## Reflection tracking and grading

The study reflection table includes the existing submissions from tagged mentees. Administrators can grade or regrade with the same five 0–20 criteria used by mentors. The database function checks the authenticated admin role and active study membership. Each future submission, edit, grade, regrade, and status change is recorded with an event time and actor when available.

## Excel export

Choose **All mentors** or one mentor to export the full study or that mentor's mentees separately. The UTC date range filters by reflection submission date. Later grading events for submissions in that range remain in the timeline so grading delay can be analyzed.

The Excel workbook has these sheets:

- **Overview:** study/filter details, generation time, counts, and UTC note.
- **Mentee Summary:** stable participant code, identifiers, paired mentor, submission/grade totals, average score, first/last submission, first grade, and mean grading hours.
- **Reflections:** submission ID, phase/type/status, all rubric scores, grade and feedback, submission/update/grade timestamps, turnaround, Gibbs sections, AI extraction fields, and uploaded file metadata.
- **Timeline:** submission/edit/grade/regrade/status events with before/after values, actor, and time since submission.
- **Study Cohort:** mentee and mentor tags, participant codes, registration IDs, pair, department, tag state, and roster notes.

The export does not include student or mentor email addresses or uploaded file URLs. Reflection content and feedback are included for qualitative analysis; treat the downloaded workbook as confidential study data.
