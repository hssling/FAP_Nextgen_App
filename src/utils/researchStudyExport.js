// Excel XML cannot contain these bytes; remove control characters from reflection text.
const stripXmlControls = value => Array.from(String(value ?? '')).filter(character => {
  const code = character.charCodeAt(0);
  return code === 9 || code === 10 || code === 13 || code >= 32;
}).join('');

const escapeXml = (value) => stripXmlControls(value)
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&apos;');

const asIso = (value) => value ? new Date(value).toISOString() : '';

const excelCell = (value) => {
  const isNumber = typeof value === 'number' && Number.isFinite(value);
  return `<Cell><Data ss:Type="${isNumber ? 'Number' : 'String'}">${escapeXml(value)}</Data></Cell>`;
};

const excelRow = (values, header = false) => `<Row>${values.map(value =>
  header ? `<Cell ss:StyleID="Header"><Data ss:Type="String">${escapeXml(value)}</Data></Cell>` : excelCell(value)
).join('')}</Row>`;

const worksheet = (name, headings, rows) => `
  <Worksheet ss:Name="${escapeXml(name)}"><Table>
    ${excelRow(headings, true)}
    ${rows.map(row => excelRow(row)).join('')}
  </Table></Worksheet>`;

const inRange = (value, startDate, endDate) => {
  if (!value) return false;
  const time = new Date(value).getTime();
  if (Number.isNaN(time)) return false;
  const start = startDate ? new Date(`${startDate}T00:00:00Z`).getTime() : -Infinity;
  const end = endDate ? new Date(`${endDate}T23:59:59.999Z`).getTime() : Infinity;
  return time >= start && time <= end;
};

const durationHours = (start, end) => {
  if (!start || !end) return '';
  const duration = (new Date(end).getTime() - new Date(start).getTime()) / 3_600_000;
  return Number.isFinite(duration) ? Number(duration.toFixed(2)) : '';
};

const participantCode = (participantsByProfile, profileId, role) => {
  const participant = participantsByProfile.get(profileId);
  return participant?.participant_role === role ? participant.participant_code : '';
};

export const buildResearchStudyWorkbook = ({
  study,
  roster = [],
  participants = [],
  reflections = [],
  events = [],
  profiles = [],
  mentorId = 'all',
  startDate = '',
  endDate = '',
  generatedAt = new Date()
}) => {
  const profileById = new Map(profiles.map(profile => [profile.id, profile]));
  const participantsByProfile = new Map(participants.map(participant => [participant.profile_id, participant]));
  const mentees = roster.filter(row => row.student_profile_id &&
    participantsByProfile.get(row.student_profile_id)?.status === 'active' &&
    (mentorId === 'all' || row.mentor_profile_id === mentorId));
  const menteeIds = new Set(mentees.map(row => row.student_profile_id));
  const mentorIds = new Set(mentees.map(row => row.mentor_profile_id).filter(Boolean));
  const filteredReflections = reflections.filter(reflection => menteeIds.has(reflection.student_id) &&
    inRange(reflection.created_at, startDate, endDate));
  const reflectionIds = new Set(filteredReflections.map(reflection => String(reflection.id)));
  // The date range filters submissions. Keep later grade/regrade events for those submissions
  // so turnaround time and the full grading history remain analyzable.
  const filteredEvents = events.filter(event => reflectionIds.has(String(event.reflection_id)));
  const reflectionByStudent = new Map();
  filteredReflections.forEach(reflection => {
    const rows = reflectionByStudent.get(reflection.student_id) || [];
    rows.push(reflection);
    reflectionByStudent.set(reflection.student_id, rows);
  });

  const summaryRows = mentees.map(row => {
    const student = profileById.get(row.student_profile_id) || {};
    const mentor = profileById.get(row.mentor_profile_id) || {};
    const studentReflections = reflectionByStudent.get(row.student_profile_id) || [];
    const graded = studentReflections.filter(reflection => reflection.status === 'Graded');
    const gradedHours = graded.map(reflection => durationHours(reflection.created_at, reflection.graded_at))
      .filter(value => value !== '');
    const scores = graded.map(reflection => Number(reflection.total_score)).filter(Number.isFinite);
    const submissions = studentReflections.map(reflection => reflection.created_at).filter(Boolean).sort();
    return [
      row.participant_code || participantCode(participantsByProfile, row.student_profile_id, 'student'),
      student.full_name || row.student_name,
      student.registration_number || row.registration_reference,
      row.department,
      participantCode(participantsByProfile, row.mentor_profile_id, 'teacher'),
      mentor.full_name || row.listed_mentor_name,
      studentReflections.length,
      graded.length,
      studentReflections.length - graded.length,
      scores.length ? Number((scores.reduce((sum, score) => sum + score, 0) / scores.length).toFixed(2)) : '',
      submissions[0] ? asIso(submissions[0]) : '',
      submissions.at(-1) ? asIso(submissions.at(-1)) : '',
      graded.length ? asIso(graded.map(reflection => reflection.graded_at).filter(Boolean).sort()[0]) : '',
      gradedHours.length ? Number((gradedHours.reduce((sum, hours) => sum + hours, 0) / gradedHours.length).toFixed(2)) : '',
      row.match_method || '',
      row.matched_at ? asIso(row.matched_at) : ''
    ];
  });

  const reflectionRows = filteredReflections.map(reflection => {
    const studentRow = mentees.find(row => row.student_profile_id === reflection.student_id);
    const mentor = profileById.get(studentRow?.mentor_profile_id) || {};
    const grader = profileById.get(reflection.graded_by) || {};
    const submissionToGradeHours = durationHours(reflection.created_at, reflection.graded_at);
    return [
      String(reflection.id),
      studentRow?.participant_code || participantCode(participantsByProfile, reflection.student_id, 'student'),
      profileById.get(reflection.student_id)?.full_name || studentRow?.student_name,
      profileById.get(reflection.student_id)?.registration_number || studentRow?.registration_reference,
      participantCode(participantsByProfile, studentRow?.mentor_profile_id, 'teacher'),
      mentor.full_name || studentRow?.listed_mentor_name,
      reflection.phase,
      reflection.reflection_type,
      reflection.status || 'Pending',
      reflection.grade,
      reflection.total_score,
      reflection.score_exploration,
      reflection.score_voice,
      reflection.score_description,
      reflection.score_emotions,
      reflection.score_analysis,
      asIso(reflection.created_at),
      asIso(reflection.updated_at),
      asIso(reflection.graded_at),
      submissionToGradeHours,
      grader.full_name || '',
      reflection.teacher_feedback,
      reflection.ai_feedback,
      reflection.content,
      reflection.gibbs_description,
      reflection.gibbs_feelings,
      reflection.gibbs_evaluation,
      reflection.gibbs_analysis,
      reflection.gibbs_conclusion,
      reflection.gibbs_action_plan,
      reflection.ai_extracted_text,
      reflection.ai_extraction_status,
      reflection.ai_extraction_provider,
      reflection.ai_extraction_model,
      reflection.ai_extraction_missing_sections?.join(', '),
      reflection.file_name,
      reflection.file_type,
      reflection.file_size
    ];
  });

  const timelineRows = filteredEvents.map(event => {
    const studentRow = mentees.find(row => row.student_profile_id === event.student_id);
    const actor = profileById.get(event.actor_id) || {};
    return [
      asIso(event.occurred_at),
      event.event_kind,
      String(event.reflection_id),
      studentRow?.participant_code || participantCode(participantsByProfile, event.student_id, 'student'),
      profileById.get(event.student_id)?.full_name || studentRow?.student_name,
      actor.full_name || '',
      event.before_status,
      event.after_status,
      event.before_grade,
      event.after_grade,
      event.before_score,
      event.after_score,
      durationHours(studentRow && filteredReflections.find(reflection => String(reflection.id) === String(event.reflection_id))?.created_at, event.occurred_at)
    ];
  });

  const cohortRows = [
    ...mentees.map(row => {
      const student = profileById.get(row.student_profile_id) || {};
      const mentor = profileById.get(row.mentor_profile_id) || {};
      const studentParticipant = participantsByProfile.get(row.student_profile_id) || {};
      return [
        studentParticipant.participant_code || '', 'student', student.full_name || row.student_name,
        student.registration_number || row.registration_reference,
        participantCode(participantsByProfile, row.mentor_profile_id, 'teacher'),
        mentor.full_name || row.listed_mentor_name,
        studentParticipant.status || 'unresolved',
        asIso(studentParticipant.enrolled_at), row.department, row.review_note
      ];
    }),
    ...[...mentorIds].map(id => {
      const mentor = profileById.get(id) || {};
      const participant = participantsByProfile.get(id) || {};
      return [participant.participant_code || '', 'mentor', mentor.full_name, '', '', '', participant.status || '',
        asIso(participant.enrolled_at), mentor.department || '', ''];
    })
  ];

  const overviewRows = [
    ['Study', study?.title || 'FAIMER Reflection Study'],
    ['Study key', study?.study_key || 'faimer_reflection_study'],
    ['Mentor filter', mentorId === 'all' ? 'All mentors' : profileById.get(mentorId)?.full_name || mentorId],
    ['Submission dates UTC', `${startDate || 'all'} through ${endDate || 'all'}`],
    ['Generated at UTC', generatedAt.toISOString()],
    ['Matched mentees in export', mentees.length],
    ['Mentees in exported cohort', summaryRows.length],
    ['Reflections in date range', filteredReflections.length],
    ['Graded reflections', filteredReflections.filter(row => row.status === 'Graded').length],
    ['Pending or other status', filteredReflections.filter(row => row.status !== 'Graded').length],
    ['Timeline events for in-range submissions', filteredEvents.length],
    ['Times are ISO 8601 UTC. Grading turnaround is measured from submission to latest grade.']
  ];

  const xml = `<?xml version="1.0"?>
<?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:o="urn:schemas-microsoft-com:office:office"
 xmlns:x="urn:schemas-microsoft-com:office:excel" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
 <Styles><Style ss:ID="Header"><Font ss:Bold="1" ss:Color="#FFFFFF"/><Interior ss:Color="#17365D" ss:Pattern="Solid"/></Style></Styles>
 ${worksheet('Overview', ['Measure', 'Value'], overviewRows)}
 ${worksheet('Mentee Summary', ['Student code', 'Student name', 'Registration ID', 'Department', 'Mentor code', 'Mentor name', 'Submitted', 'Graded', 'Pending', 'Mean score', 'First submission UTC', 'Latest submission UTC', 'First grade UTC', 'Mean grading hours', 'Match method', 'Study tag time UTC'], summaryRows)}
 ${worksheet('Reflections', ['Reflection ID', 'Student code', 'Student name', 'Registration ID', 'Mentor code', 'Mentor name', 'Phase', 'Reflection type', 'Status', 'Grade', 'Total score', 'Exploration', 'Voice', 'Description', 'Emotions', 'Analysis', 'Submitted at UTC', 'Updated at UTC', 'Graded at UTC', 'Submission to grade hours', 'Graded by', 'Mentor feedback', 'AI feedback', 'Legacy content', 'Gibbs description', 'Gibbs feelings', 'Gibbs evaluation', 'Gibbs analysis', 'Gibbs conclusion', 'Gibbs action plan', 'Extracted text', 'AI extraction status', 'AI provider', 'AI model', 'Missing Gibbs sections', 'Uploaded file name', 'File type', 'File size bytes'], reflectionRows)}
 ${worksheet('Timeline', ['Event time UTC', 'Event', 'Reflection ID', 'Student code', 'Student name', 'Actor', 'Previous status', 'New status', 'Previous grade', 'New grade', 'Previous score', 'New score', 'Hours after submission'], timelineRows)}
 ${worksheet('Study Cohort', ['Participant code', 'Role', 'Name', 'Registration ID', 'Paired mentor code', 'Paired mentor name', 'Tag status', 'Tagged at UTC', 'Department', 'Roster note'], cohortRows)}
</Workbook>`;
  return xml;
};

export const downloadResearchStudyWorkbook = (options) => {
  const workbookXml = buildResearchStudyWorkbook(options);
  const blob = new Blob(['\uFEFF', workbookXml], { type: 'application/vnd.ms-excel;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  const date = new Date().toISOString().slice(0, 10);
  const mentorPart = options.mentorId && options.mentorId !== 'all'
    ? `-${String(options.mentorName || 'mentor').toLowerCase().replace(/[^a-z0-9]+/g, '-')}` : '-all-mentors';
  link.href = url;
  link.download = `fap-research-reflections${mentorPart}-${date}.xls`;
  link.click();
  URL.revokeObjectURL(url);
};
