import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertCircle, CheckCircle, Clock3, Download, FileSpreadsheet, RefreshCw, Save, Search, ShieldCheck, Users } from 'lucide-react';
import { supabase } from '../services/supabaseClient';
import { downloadResearchStudyWorkbook } from '../utils/researchStudyExport';

const STUDY_KEY = 'faimer_reflection_study';
const SCORE_FIELDS = [
  ['score_exploration', 'Exploration'], ['score_voice', 'Voice'],
  ['score_description', 'Description'], ['score_emotions', 'Emotions'], ['score_analysis', 'Analysis']
];
const GIBBS_FIELDS = [
  ['gibbs_description', 'Description'], ['gibbs_feelings', 'Feelings'],
  ['gibbs_evaluation', 'Evaluation'], ['gibbs_analysis', 'Analysis'],
  ['gibbs_conclusion', 'Conclusion'], ['gibbs_action_plan', 'Action plan']
];

const cleanLookup = value => String(value || '').toLowerCase().normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, '');
const cleanNameTokens = value => String(value || '').toLowerCase().normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '').match(/[a-z0-9]+/g)?.sort().join(' ') || '';
const cleanEmail = value => String(value || '').trim().toLowerCase();
const numberParts = value => [...new Set((String(value || '').match(/\d+/g) || [])
  .map(part => part.replace(/^0+(?=\d)/, '')))];

const findStudentMatch = (rosterRow, profiles) => {
  const students = profiles.filter(profile => profile.role === 'student' && profile.is_active === true);
  const names = String(rosterRow.student_name || '').split(/[/|]/).map(name => name.trim()).filter(Boolean);
  const exactNames = new Set(names.map(cleanLookup).filter(Boolean));
  const tokenNames = new Set(names.map(cleanNameTokens).filter(Boolean));
  const byName = students.filter(profile => exactNames.has(cleanLookup(profile.full_name)));
  if (byName.length === 1) return { profile: byName[0], method: 'Exact name' };
  if (byName.length > 1) return { profile: null, method: 'Duplicate name; choose a profile' };

  const byNameTokens = students.filter(profile => tokenNames.has(cleanNameTokens(profile.full_name)));
  if (byNameTokens.length === 1) return { profile: byNameTokens[0], method: 'Name tokens match (order/alias)' };
  if (byNameTokens.length > 1) return { profile: null, method: 'Ambiguous name/alias; choose a profile' };

  const reference = numberParts(rosterRow.registration_reference);
  if (reference.length === 1) {
    const byId = students.filter(profile => {
      const values = [profile.registration_number, profile.username].flatMap(numberParts);
      return reference.some(part => values.some(value => value === part || value.endsWith(part.padStart(3, '0'))));
    });
    if (byId.length === 1) return { profile: byId[0], method: 'Unique roll/registration match' };
    if (byId.length > 1) return { profile: null, method: 'Duplicate roll number; choose a profile' };
  }
  return { profile: null, method: 'No unique app profile match' };
};

const readAllPages = async (query) => {
  const output = [];
  const pageSize = 500;
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await query.range(from, from + pageSize - 1);
    if (error) throw error;
    output.push(...(data || []));
    if (!data || data.length < pageSize) return output;
  }
};

const csvCell = value => `"${String(value ?? '').replace(/"/g, '""')}"`;

const ResearchStudyPanel = ({ adminId }) => {
  const [study, setStudy] = useState(null);
  const [roster, setRoster] = useState([]);
  const [profiles, setProfiles] = useState([]);
  const [mappings, setMappings] = useState([]);
  const [participants, setParticipants] = useState([]);
  const [reflections, setReflections] = useState([]);
  const [events, setEvents] = useState([]);
  const [resolutions, setResolutions] = useState({});
  const [search, setSearch] = useState('');
  const [mentorFilter, setMentorFilter] = useState('all');
  const [rosterOrder, setRosterOrder] = useState('currentMentor');
  const [reflectionOrder, setReflectionOrder] = useState('submittedNewest');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [grading, setGrading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [gradeTarget, setGradeTarget] = useState(null);
  const [scores, setScores] = useState(Object.fromEntries(SCORE_FIELDS.map(([key]) => [key, 0])));
  const [feedback, setFeedback] = useState('');

  const refresh = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const { data: loadedStudy, error: studyError } = await supabase
        .from('research_studies').select('*').eq('study_key', STUDY_KEY).single();
      if (studyError) throw studyError;
      const [rosterRows, participantRows, profileRows, mappingResult] = await Promise.all([
        readAllPages(supabase.from('research_study_roster').select('*').eq('study_id', loadedStudy.id).order('student_name')),
        readAllPages(supabase.from('research_study_participants').select('*').eq('study_id', loadedStudy.id)),
        readAllPages(supabase.from('profiles').select('id, full_name, username, registration_number, email, department, role, is_active').in('role', ['student', 'teacher']).order('full_name')),
        readAllPages(supabase.from('teacher_student_mappings').select('student_id, teacher_id, is_active').eq('is_active', true))
      ]);
      const studentIds = [...new Set(rosterRows.map(row => row.student_profile_id).filter(Boolean))];
      let reflectionRows = [];
      let eventRows = [];
      if (studentIds.length) {
        reflectionRows = await readAllPages(supabase.from('reflections').select('*').in('student_id', studentIds).order('created_at', { ascending: true }));
        eventRows = await readAllPages(supabase.from('research_reflection_events').select('*').eq('study_id', loadedStudy.id).order('occurred_at', { ascending: true }));
      }
      setStudy(loadedStudy);
      setRoster(rosterRows || []);
      setParticipants(participantRows || []);
      setProfiles(profileRows || []);
      setMappings(mappingResult || []);
      setReflections(reflectionRows || []);
      setEvents(eventRows || []);

      setResolutions(previous => {
        const next = { ...previous };
        const profileIds = new Set((profileRows || []).map(profile => profile.id));
        (rosterRows || []).forEach(row => {
          const savedId = row.student_profile_id && profileIds.has(row.student_profile_id) ? row.student_profile_id : '';
          const autoMatch = savedId ? null : findStudentMatch(row, profileRows || []);
          const studentId = previous[row.id]?.studentId || savedId || autoMatch?.profile?.id || '';
          const assigned = (mappingResult || []).filter(mapping => mapping.student_id === studentId)
            .map(mapping => mapping.teacher_id).filter(id => (profileRows || []).some(profile => profile.id === id && profile.role === 'teacher'));
          const mentorId = previous[row.id]?.mentorId || row.mentor_profile_id || (assigned.length === 1 ? assigned[0] : '');
          next[row.id] = {
            studentId,
            mentorId,
            method: row.match_method || (savedId ? 'Previously matched' : autoMatch?.method || 'No unique app profile match')
          };
        });
        return next;
      });
    } catch (loadError) {
      console.error('[Research Study] Could not load study data:', loadError);
      setError(loadError.message || 'Could not load the research workspace.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { refresh(); }, [refresh]);

  const profilesById = useMemo(() => new Map(profiles.map(profile => [profile.id, profile])), [profiles]);
  const participantsById = useMemo(() => new Map(participants.map(participant => [participant.profile_id, participant])), [participants]);
  const duplicateStudentIds = useMemo(() => {
    const uses = new Map();
    roster.forEach(row => {
      const studentId = resolutions[row.id]?.studentId || row.student_profile_id;
      if (studentId) uses.set(studentId, (uses.get(studentId) || 0) + 1);
    });
    return new Set([...uses].filter(([, count]) => count > 1).map(([studentId]) => studentId));
  }, [roster, resolutions]);
  const mentorOptionsByStudent = useMemo(() => mappings.reduce((acc, mapping) => {
    const mentor = profilesById.get(mapping.teacher_id);
    if (!mentor || mentor.role !== 'teacher' || mentor.is_active !== true) return acc;
    acc[mapping.student_id] = [...(acc[mapping.student_id] || []), mentor];
    return acc;
  }, {}), [mappings, profilesById]);
  const mentorMatchesRoster = (row, mentor) => {
    if (!mentor) return false;
    const emailMatches = row.source_mentor_email && cleanEmail(row.source_mentor_email) === cleanEmail(mentor.email);
    const nameMatches = cleanLookup(row.listed_mentor_name).replace(/^dr/, '') === cleanLookup(mentor.full_name).replace(/^dr/, '');
    return Boolean(emailMatches || nameMatches);
  };

  const resolvedCount = roster.filter(row => resolutions[row.id]?.studentId).length;
  const unresolvedCount = roster.length - resolvedCount;
  const activeStudentTags = participants.filter(row => row.status === 'active' && row.participant_role === 'student');
  const activeMentorTags = participants.filter(row => row.status === 'active' && row.participant_role === 'teacher');
  const activeStudentIds = new Set(activeStudentTags.map(row => row.profile_id));
  const filteredRoster = roster.filter(row => {
    const resolution = resolutions[row.id] || {};
    const student = profilesById.get(resolution.studentId) || {};
    const mentor = profilesById.get(resolution.mentorId) || {};
    const query = search.toLowerCase().trim();
    const matchesSearch = !query || [row.student_name, row.registration_reference, row.listed_mentor_name, mentor.full_name, student.full_name]
      .some(value => String(value || '').toLowerCase().includes(query));
    const matchesMentor = mentorFilter === 'all' || resolution.mentorId === mentorFilter;
    return matchesSearch && matchesMentor;
  }).sort((left, right) => {
    const leftResolution = resolutions[left.id] || {};
    const rightResolution = resolutions[right.id] || {};
    const leftStudent = profilesById.get(leftResolution.studentId) || {};
    const rightStudent = profilesById.get(rightResolution.studentId) || {};
    const leftMentor = profilesById.get(leftResolution.mentorId) || {};
    const rightMentor = profilesById.get(rightResolution.mentorId) || {};
    const textOrder = (a, b) => String(a || '').localeCompare(String(b || ''), undefined, { sensitivity: 'base', numeric: true });
    const studentNameOrder = textOrder(leftStudent.full_name || left.student_name, rightStudent.full_name || right.student_name);
    const isDescending = rosterOrder.endsWith('Desc');
    const order = rosterOrder.startsWith('listedMentor')
      ? textOrder(left.listed_mentor_name, right.listed_mentor_name) || studentNameOrder
      : rosterOrder.startsWith('currentMentor')
        ? textOrder(leftMentor.full_name, rightMentor.full_name) || studentNameOrder
        : rosterOrder === 'registration'
          ? textOrder(left.registration_reference, right.registration_reference) || studentNameOrder
          : studentNameOrder;
    return isDescending ? -order : order;
  });
  const taggableCount = roster.filter(row => {
    const resolution = resolutions[row.id] || {};
    return resolution.studentId && resolution.mentorId && !participantsById.has(resolution.studentId) &&
      !duplicateStudentIds.has(resolution.studentId);
  }).length;
  const mentorReviewCount = roster.filter(row => {
    const resolution = resolutions[row.id] || {};
    const mentor = profilesById.get(resolution.mentorId);
    return resolution.studentId && mentor && !mentorMatchesRoster(row, mentor);
  }).length;
  const visibleReflections = reflections.filter(reflection => activeStudentIds.has(reflection.student_id))
    .filter(reflection => mentorFilter === 'all' || roster.some(row => row.student_profile_id === reflection.student_id && row.mentor_profile_id === mentorFilter))
    .filter(reflection => !startDate || new Date(reflection.created_at) >= new Date(`${startDate}T00:00:00Z`))
    .filter(reflection => !endDate || new Date(reflection.created_at) <= new Date(`${endDate}T23:59:59.999Z`))
    .sort((left, right) => {
      const leftRow = roster.find(row => row.student_profile_id === left.student_id);
      const rightRow = roster.find(row => row.student_profile_id === right.student_id);
      const leftStudent = profilesById.get(left.student_id)?.full_name || leftRow?.student_name || '';
      const rightStudent = profilesById.get(right.student_id)?.full_name || rightRow?.student_name || '';
      const leftMentor = profilesById.get(leftRow?.mentor_profile_id)?.full_name || leftRow?.listed_mentor_name || '';
      const rightMentor = profilesById.get(rightRow?.mentor_profile_id)?.full_name || rightRow?.listed_mentor_name || '';
      const textOrder = (a, b) => String(a || '').localeCompare(String(b || ''), undefined, { sensitivity: 'base', numeric: true });
      switch (reflectionOrder) {
        case 'submittedOldest': return new Date(left.created_at || 0) - new Date(right.created_at || 0);
        case 'mentee': return textOrder(leftStudent, rightStudent) || new Date(right.created_at || 0) - new Date(left.created_at || 0);
        case 'mentor': return textOrder(leftMentor, rightMentor) || textOrder(leftStudent, rightStudent);
        case 'status': return textOrder(left.status || 'Pending', right.status || 'Pending') || new Date(right.created_at || 0) - new Date(left.created_at || 0);
        case 'grade': return textOrder(left.grade || '', right.grade || '') || textOrder(leftStudent, rightStudent);
        case 'score': return (Number(right.total_score ?? -1) - Number(left.total_score ?? -1)) || new Date(right.created_at || 0) - new Date(left.created_at || 0);
        case 'gradedNewest': return new Date(right.graded_at || 0) - new Date(left.graded_at || 0) || new Date(right.created_at || 0) - new Date(left.created_at || 0);
        default: return new Date(right.created_at || 0) - new Date(left.created_at || 0);
      }
    });

  const setResolution = (row, field, value) => {
    setResolutions(current => ({ ...current, [row.id]: { ...current[row.id], [field]: value } }));
    if (field === 'studentId') {
      const currentMentors = mentorOptionsByStudent[value] || [];
      setResolutions(current => ({ ...current, [row.id]: {
        ...current[row.id], studentId: value, mentorId: currentMentors.length === 1 ? currentMentors[0].id : ''
      } }));
    }
  };

  const saveStudyTags = async () => {
    if (!study) return;
    const targets = roster.filter(row => {
      const resolution = resolutions[row.id] || {};
      const studentId = resolution.studentId;
      const mentor = profilesById.get(resolution.mentorId);
      return studentId && resolution.mentorId && mentor && !participantsById.has(studentId) && !duplicateStudentIds.has(studentId);
    });
    if (!targets.length) {
      setNotice('All matched mentees are already tagged.');
      return;
    }
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const now = new Date().toISOString();
      const rosterUpdates = targets.map(row => ({
        ...row,
        student_profile_id: resolutions[row.id].studentId,
        mentor_profile_id: resolutions[row.id].mentorId || null,
        match_method: resolutions[row.id].method,
        matched_at: row.matched_at || now,
        mentor_reviewed_at: row.mentor_reviewed_at || now,
        mentor_reviewed_by: row.mentor_reviewed_by || adminId,
        mentor_override_reason: mentorMatchesRoster(row, profilesById.get(resolutions[row.id].mentorId))
          ? (row.mentor_override_reason || 'Current active app mentor matches the study roster.')
          : (row.mentor_override_reason || 'Current active app mentor used as the study pairing per administrator instruction; app assignment was not changed.')
      }));
      const { error: rosterError } = await supabase.from('research_study_roster')
        .upsert(rosterUpdates, { onConflict: 'id' });
      if (rosterError) throw rosterError;

      const participantRows = [];
      const tagCodes = new Map();
      roster.forEach((row, index) => {
        tagCodes.set(row.student_profile_id || resolutions[row.id]?.studentId, `FAP-S${String(index + 1).padStart(3, '0')}`);
      });
      targets.forEach(row => {
        const studentId = resolutions[row.id].studentId;
        const mentorId = resolutions[row.id].mentorId;
        if (!participantsById.has(studentId)) participantRows.push({
          study_id: study.id, profile_id: studentId, participant_role: 'student',
          participant_code: tagCodes.get(studentId), paired_mentor_id: mentorId || null, created_by: adminId
        });
        if (mentorId && !participantsById.has(mentorId)) participantRows.push({
          study_id: study.id, profile_id: mentorId, participant_role: 'teacher',
          participant_code: `FAP-M-${mentorId.slice(0, 8).toUpperCase()}`, created_by: adminId
        });
      });
      if (participantRows.length) {
        const { error: participantError } = await supabase.from('research_study_participants')
          .upsert(participantRows, { onConflict: 'study_id,profile_id', ignoreDuplicates: true });
        if (participantError) throw participantError;
      }
      setNotice(`Tagged ${targets.length} verified mentees and their already-assigned mentors. No app assignments were changed.`);
      await refresh();
    } catch (saveError) {
      console.error('[Research Study] Could not save cohort tags:', saveError);
      setError(saveError.message || 'Could not save cohort tags.');
    } finally {
      setSaving(false);
    }
  };

  const setParticipantStatus = async (participant, status) => {
    setSaving(true);
    setError('');
    try {
      const { error: updateError } = await supabase.from('research_study_participants')
        .update({ status, withdrawn_at: status === 'withdrawn' ? new Date().toISOString() : null,
          status_changed_at: new Date().toISOString(), status_changed_by: adminId })
        .eq('study_id', participant.study_id).eq('profile_id', participant.profile_id);
      if (updateError) throw updateError;
      await refresh();
    } catch (updateError) {
      setError(updateError.message || 'Could not update participant status.');
    } finally {
      setSaving(false);
    }
  };

  const matchedActiveRoster = roster.filter(row => row.student_profile_id && activeStudentIds.has(row.student_profile_id));
  const availableMentors = [...new Map(matchedActiveRoster.map(row => [row.mentor_profile_id, profilesById.get(row.mentor_profile_id)])
    .filter(([id, profile]) => id && profile)).values()];
  const exportWorkbook = () => downloadResearchStudyWorkbook({
    study, roster: matchedActiveRoster, participants, reflections, events, profiles,
    mentorId: mentorFilter, mentorName: profilesById.get(mentorFilter)?.full_name, startDate, endDate
  });

  const startGrading = reflection => {
    setGradeTarget(reflection);
    setScores(Object.fromEntries(SCORE_FIELDS.map(([key]) => [key, Number(reflection[key] || 0)])));
    setFeedback(reflection.teacher_feedback || '');
  };
  const saveGrade = async () => {
    if (!gradeTarget) return;
    setGrading(true);
    setError('');
    try {
      const { error: gradeError } = await supabase.rpc('admin_grade_research_reflection', {
        p_reflection_id: String(gradeTarget.id), p_scores: scores, p_feedback: feedback
      });
      if (gradeError) throw gradeError;
      setGradeTarget(null);
      setNotice('Study reflection graded. The grader and timestamp are recorded in the timeline.');
      await refresh();
    } catch (gradeError) {
      setError(gradeError.message || 'Could not save the reflection grade.');
    } finally {
      setGrading(false);
    }
  };

  const downloadTemplate = () => {
    const headers = ['student_name', 'registration_reference', 'department', 'mentor_name', 'review_note'];
    const rows = roster.map(row => [row.student_name, row.registration_reference, row.department, row.listed_mentor_name, row.review_note]);
    const blob = new Blob(['\uFEFF', [headers, ...rows].map(row => row.map(csvCell).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'fap-faimer-study-cohort-review.csv';
    link.click();
    URL.revokeObjectURL(url);
  };

  const inputStyle = { padding: '0.55rem 0.7rem', border: '1px solid #CBD5E1', borderRadius: 7, width: '100%', background: 'white' };
  const buttonStyle = (background, color = 'white') => ({ padding: '0.65rem 0.9rem', display: 'inline-flex', alignItems: 'center', gap: '0.45rem', border: 'none', borderRadius: 8, background, color, fontWeight: 700, cursor: 'pointer' });
  const disclosureStyle = { border: '1px solid #E2E8F0', borderRadius: 12, background: 'white', overflow: 'hidden' };
  const disclosureSummaryStyle = { padding: '0.9rem 1rem', background: '#F8FAFC', color: '#0F172A', cursor: 'pointer' };

  return (
    <section style={{ display: 'grid', gap: '1rem' }}>
      <div style={{ padding: '1.25rem', border: '1px solid #C7D2FE', background: '#F8FAFC', borderRadius: 12 }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '1rem' }}>
          <div>
            <h2 style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 8, color: '#0F172A' }}><ShieldCheck size={21} color="#4F46E5" />{study?.title || 'FAIMER Reflection Study'}</h2>
            <p style={{ color: '#475569', margin: '0.4rem 0 0', lineHeight: 1.5 }}>
              Study tags are separate from app mentor assignments. Cohort pairing snapshots use the active mappings already in FAP.
            </p>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            <button onClick={refresh} disabled={loading || saving} style={buttonStyle('#FFFFFF', '#334155')}><RefreshCw size={16} />Refresh</button>
            <button onClick={downloadTemplate} disabled={loading} style={buttonStyle('#E0E7FF', '#3730A3')}><Download size={16} />Cohort CSV</button>
            <button onClick={exportWorkbook} disabled={loading || matchedActiveRoster.length === 0} style={buttonStyle('#1D4ED8')}><FileSpreadsheet size={16} />Export Excel</button>
          </div>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 10, marginTop: 16 }}>
          {[
            ['Mentee roster', roster.length], ['Matched profiles', resolvedCount], ['Needs identity review', unresolvedCount],
            ['Tagged mentees', activeStudentTags.length], ['Tagged mentors', activeMentorTags.length], ['Roster/app mentor differences', mentorReviewCount]
          ].map(([label, value]) => <div key={label} style={{ background: 'white', border: '1px solid #E2E8F0', borderRadius: 8, padding: '0.75rem' }}>
            <div style={{ color: '#64748B', fontSize: '0.72rem', textTransform: 'uppercase', fontWeight: 700 }}>{label}</div>
            <div style={{ color: '#0F172A', fontSize: '1.35rem', fontWeight: 800 }}>{loading ? '…' : value}</div>
          </div>)}
        </div>
      </div>

      {error && <div role="alert" style={{ padding: '0.85rem', background: '#FEF2F2', border: '1px solid #FECACA', borderRadius: 8, color: '#991B1B', display: 'flex', gap: 8 }}><AlertCircle size={18} />{error}</div>}
      {notice && <div role="status" style={{ padding: '0.85rem', background: '#F0FDF4', border: '1px solid #BBF7D0', borderRadius: 8, color: '#166534', display: 'flex', gap: 8 }}><CheckCircle size={18} />{notice}</div>}
      {(unresolvedCount > 0 || mentorReviewCount > 0 || duplicateStudentIds.size > 0) && !loading && <div style={{ padding: '0.85rem', background: '#FFFBEB', border: '1px solid #FDE68A', borderRadius: 8, color: '#854D0E' }}>
        {unresolvedCount} roster rows need an identity match. {duplicateStudentIds.size} app profiles are selected for multiple roster rows and must be corrected before tagging. {mentorReviewCount} current app mentor pairings differ from the source list; the study snapshot will follow the app assignment you already made. App allocations will not be changed.
      </div>}

      <details open style={disclosureStyle}>
        <summary style={disclosureSummaryStyle}>
          <strong>Cohort review and tagging</strong>
          <span style={{ display: 'block', margin: '0.25rem 0 0', color: '#64748B', fontSize: '0.82rem', fontWeight: 400 }}>
            Review mentee profiles and the current app mentor pairings before exporting.
          </span>
        </summary>
        <div style={{ padding: '1rem' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'end', gap: 10, marginBottom: 12 }}>
          <label style={{ minWidth: 220, flex: 1 }}>Search cohort
            <div style={{ position: 'relative', marginTop: 5 }}><Search size={16} style={{ position: 'absolute', top: 10, left: 10, color: '#64748B' }} /><input style={{ ...inputStyle, paddingLeft: 34 }} value={search} onChange={event => setSearch(event.target.value)} placeholder="Student, registration ID or mentor" /></div>
          </label>
          <label style={{ minWidth: 190 }}>Mentor report
            <select style={{ ...inputStyle, marginTop: 5 }} value={mentorFilter} onChange={event => setMentorFilter(event.target.value)}>
              <option value="all">All mentors</option>
              {availableMentors.map(mentor => <option key={mentor.id} value={mentor.id}>{mentor.full_name}</option>)}
            </select>
          </label>
          <label style={{ minWidth: 210 }}>Order cohort
            <select style={{ ...inputStyle, marginTop: 5 }} value={rosterOrder} onChange={event => setRosterOrder(event.target.value)}>
              <option value="currentMentor">Current FAP mentor (new, A–Z)</option>
              <option value="currentMentorDesc">Current FAP mentor (new, Z–A)</option>
              <option value="listedMentor">Roster mentor (old, A–Z)</option>
              <option value="listedMentorDesc">Roster mentor (old, Z–A)</option>
              <option value="student">Mentee name (A–Z)</option>
              <option value="studentDesc">Mentee name (Z–A)</option>
              <option value="registration">Registration ID (A–Z)</option>
            </select>
          </label>
          <label>From (UTC)<input type="date" style={{ ...inputStyle, marginTop: 5 }} value={startDate} onChange={event => setStartDate(event.target.value)} /></label>
          <label>Through (UTC)<input type="date" style={{ ...inputStyle, marginTop: 5 }} value={endDate} onChange={event => setEndDate(event.target.value)} /></label>
          <button onClick={saveStudyTags} disabled={loading || saving || taggableCount === 0} style={buttonStyle('#0F766E')}><Users size={16} />{saving ? 'Saving…' : `Tag ${taggableCount} verified pairs`}</button>
        </div>
        <p style={{ margin: '0 0 0.7rem', color: '#64748B', fontSize: '0.82rem' }}>
          Mentor filter exports that mentor’s mentees as a separate Excel workbook. Dates filter reflections by submission date; all exported times are UTC.
        </p>
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 940 }}>
            <thead><tr>{['Mentee in study list', 'App mentee profile', 'Expected mentor', 'Current app mentor', 'Study tag', 'Review'].map(text => <th key={text} style={{ textAlign: 'left', background: '#F1F5F9', color: '#475569', fontSize: '0.75rem', padding: 9, whiteSpace: 'nowrap' }}>{text}</th>)}</tr></thead>
            <tbody>
              {filteredRoster.map(row => {
                const resolution = resolutions[row.id] || {};
                const student = profilesById.get(resolution.studentId);
                const mentorOptions = mentorOptionsByStudent[resolution.studentId] || [];
                const studentOptions = profiles.filter(profile => profile.role === 'student' && profile.is_active === true);
                const mentor = profilesById.get(resolution.mentorId);
                const tag = participantsById.get(resolution.studentId);
                const mentorMatches = mentorMatchesRoster(row, mentor);
                return <tr key={row.id} style={{ borderBottom: '1px solid #E2E8F0' }}>
                  <td style={{ padding: 9 }}><strong>{row.student_name}</strong><div style={{ fontSize: '0.74rem', color: '#64748B' }}>ID {row.registration_reference || '—'} · {row.department || '—'}</div>{row.review_note && <div style={{ fontSize: '0.72rem', color: '#92400E' }}>{row.review_note}</div>}</td>
                  <td style={{ padding: 9, minWidth: 220 }}>
                    {row.student_profile_id && !duplicateStudentIds.has(row.student_profile_id) ? <span>{student?.full_name || row.student_name}<small style={{ display: 'block', color: '#64748B' }}>{student?.registration_number || student?.username || ''}</small></span> : <select aria-label={`Match ${row.student_name}`} style={inputStyle} value={resolution.studentId || ''} onChange={event => setResolution(row, 'studentId', event.target.value)}>
                      <option value="">Choose verified student…</option>
                      <optgroup label="Active app student profiles">
                        {studentOptions.map(profile => <option key={profile.id} value={profile.id}>{profile.full_name} · {profile.registration_number || profile.username || profile.id.slice(0, 8)}</option>)}
                      </optgroup>
                    </select>}
                  </td>
                  <td style={{ padding: 9 }}>{row.listed_mentor_name || '—'}<small style={{ display: 'block', color: '#64748B' }}>Expected roster pairing</small></td>
                  <td style={{ padding: 9, minWidth: 210 }}>
                    {row.student_profile_id ? <span>{mentor?.full_name || row.listed_mentor_name || 'No mentor snapshot'}<small style={{ display: 'block', color: '#64748B' }}>Recorded from existing app allocation</small></span> : mentorOptions.length > 1 ? <select aria-label={`Choose current mentor for ${row.student_name}`} style={inputStyle} value={resolution.mentorId || ''} onChange={event => setResolution(row, 'mentorId', event.target.value)}>
                      <option value="">Choose existing mentor…</option>{mentorOptions.map(option => <option key={option.id} value={option.id}>{option.full_name}</option>)}
                    </select> : <span>{mentorOptions[0]?.full_name || 'No active mentor mapping'}<small style={{ display: 'block', color: '#64748B' }}>App allocation remains unchanged</small></span>}
                  </td>
                  <td style={{ padding: 9 }}>{tag?.status === 'active' ? <span style={{ color: '#047857', fontWeight: 700 }}>Study tagged</span> : row.student_profile_id ? 'Not tagged' : 'Pending match'}</td>
                  <td style={{ padding: 9, color: student ? '#047857' : '#B45309', fontSize: '0.8rem' }}>
                    <div>{row.match_method || resolution.method || 'No unique app profile match'}</div>
                    {student && duplicateStudentIds.has(student.id) && <small style={{ display: 'block', color: '#B91C1C' }}>This app profile is selected for multiple roster rows. Resolve the duplicate before tagging.</small>}
                    {student && mentor && !mentorMatches && <small style={{ display: 'block', color: '#B45309', marginTop: 4 }}>Roster mentor differs. Study will use this existing app pairing.</small>}
                    {row.mentor_override_reason && <small style={{ display: 'block', color: '#047857' }}>Pairing snapshot {row.mentor_reviewed_at ? new Date(row.mentor_reviewed_at).toISOString() : ''}</small>}
                  </td>
                </tr>;
              })}
              {!filteredRoster.length && <tr><td colSpan="6" style={{ padding: 20, textAlign: 'center', color: '#64748B' }}>No cohort rows match these filters.</td></tr>}
            </tbody>
          </table>
        </div>
        </div>
      </details>

      <details style={disclosureStyle}>
        <summary style={disclosureSummaryStyle}>
          <strong>Reflection submissions and grading</strong>
          <span style={{ display: 'block', margin: '0.25rem 0 0', color: '#64748B', fontSize: '0.82rem', fontWeight: 400 }}>
            {visibleReflections.length} reflections match the selected mentor and date filters.
          </span>
        </summary>
        <div style={{ padding: '1rem' }}>
        <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 10 }}>
          <label style={{ minWidth: 230, maxWidth: 320, width: '100%' }}>Order reflections
            <select style={{ ...inputStyle, marginTop: 5 }} value={reflectionOrder} onChange={event => setReflectionOrder(event.target.value)}>
              <option value="submittedNewest">Submission time (newest first)</option>
              <option value="submittedOldest">Submission time (oldest first)</option>
              <option value="mentee">Mentee name (A–Z)</option>
              <option value="mentor">Mentor name (A–Z)</option>
              <option value="status">Grading status</option>
              <option value="grade">Grade</option>
              <option value="score">Score (highest first)</option>
              <option value="gradedNewest">Graded time (newest first)</option>
            </select>
          </label>
        </div>
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 900 }}>
            <thead><tr>{['Submitted (UTC)', 'Mentee', 'Mentor', 'Phase', 'Status', 'Grade', 'Score', 'Graded (UTC)', 'Action'].map(text => <th key={text} style={{ textAlign: 'left', background: '#F1F5F9', color: '#475569', fontSize: '0.75rem', padding: 9, whiteSpace: 'nowrap' }}>{text}</th>)}</tr></thead>
            <tbody>
              {visibleReflections.map(reflection => {
                  const row = roster.find(item => item.student_profile_id === reflection.student_id);
                  const student = profilesById.get(reflection.student_id);
                  const mentor = profilesById.get(row?.mentor_profile_id);
                  return <tr key={reflection.id} style={{ borderBottom: '1px solid #E2E8F0' }}>
                    <td style={{ padding: 9, whiteSpace: 'nowrap' }}>{reflection.created_at ? new Date(reflection.created_at).toISOString() : '—'}</td>
                    <td style={{ padding: 9 }}>{student?.full_name || row?.student_name}<small style={{ display: 'block', color: '#64748B' }}>{student?.registration_number || row?.registration_reference}</small></td>
                    <td style={{ padding: 9 }}>{mentor?.full_name || row?.listed_mentor_name || '—'}</td>
                    <td style={{ padding: 9 }}>{reflection.phase || '—'}</td>
                    <td style={{ padding: 9 }}>{reflection.status || 'Pending'}</td>
                    <td style={{ padding: 9 }}>{reflection.grade || '—'}</td>
                    <td style={{ padding: 9 }}>{reflection.total_score ?? '—'}</td>
                    <td style={{ padding: 9, whiteSpace: 'nowrap' }}>{reflection.graded_at ? new Date(reflection.graded_at).toISOString() : '—'}</td>
                    <td style={{ padding: 9 }}><button onClick={() => startGrading(reflection)} style={buttonStyle('#ECFDF5', '#047857')}>{reflection.status === 'Graded' ? 'Regrade' : 'Grade'}</button></td>
                  </tr>;
                })}
              {!visibleReflections.length && <tr><td colSpan="9" style={{ padding: 20, textAlign: 'center', color: '#64748B' }}>{activeStudentIds.size ? 'No reflections match these mentor and date filters.' : 'Tag the matched cohort to load its reflection records.'}</td></tr>}
            </tbody>
          </table>
        </div>
        <p style={{ margin: '0.6rem 0 0', color: '#64748B', fontSize: '0.78rem' }}>Admin grades use the existing five 0–20 rubric dimensions and are logged with administrator and time in the research timeline.</p>
        </div>
      </details>

      <details style={disclosureStyle}>
        <summary style={disclosureSummaryStyle}>
          <strong>Study participant tags</strong>
          <span style={{ display: 'block', margin: '0.25rem 0 0', color: '#64748B', fontSize: '0.82rem', fontWeight: 400 }}>
            {activeStudentTags.length} active mentees and {activeMentorTags.length} active mentors.
          </span>
        </summary>
        <div style={{ padding: '1rem' }}>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 8 }}>
          {participants.map(participant => <div key={participant.profile_id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, padding: '0.65rem', border: '1px solid #E2E8F0', borderRadius: 8 }}>
            <div><strong>{profilesById.get(participant.profile_id)?.full_name || 'Account'}</strong><div style={{ color: '#64748B', fontSize: '0.75rem' }}>{participant.participant_code} · {participant.participant_role} · {participant.status}</div></div>
            <button disabled={saving} onClick={() => setParticipantStatus(participant, participant.status === 'active' ? 'withdrawn' : 'active')} style={buttonStyle(participant.status === 'active' ? '#FEF2F2' : '#F0FDF4', participant.status === 'active' ? '#B91C1C' : '#047857')}>
              {participant.status === 'active' ? 'Withdraw' : 'Restore'}
            </button>
          </div>)}
          {!participants.length && <div style={{ color: '#64748B' }}>No participants tagged yet.</div>}
        </div>
        </div>
      </details>

      {gradeTarget && <div role="dialog" aria-modal="true" aria-label="Grade study reflection" onClick={() => setGradeTarget(null)} style={{ position: 'fixed', inset: 0, zIndex: 1100, padding: 16, display: 'grid', placeItems: 'center', background: 'rgba(15,23,42,.56)' }}>
        <div onClick={event => event.stopPropagation()} style={{ width: 'min(900px,100%)', maxHeight: '92vh', overflowY: 'auto', background: 'white', borderRadius: 12, padding: 20, boxShadow: '0 24px 64px rgba(15,23,42,.3)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'start' }}><div><h2 style={{ margin: 0 }}>Grade reflection</h2><p style={{ color: '#64748B' }}>{profilesById.get(gradeTarget.student_id)?.full_name} · submitted {gradeTarget.created_at ? new Date(gradeTarget.created_at).toISOString() : '—'}</p></div><button onClick={() => setGradeTarget(null)} style={buttonStyle('#F1F5F9', '#334155')}>Close</button></div>
          <div style={{ display: 'grid', gap: 12, padding: 14, maxHeight: 300, overflowY: 'auto', border: '1px solid #E2E8F0', borderRadius: 8, background: '#F8FAFC' }}>
            {GIBBS_FIELDS.some(([field]) => gradeTarget[field]) ? GIBBS_FIELDS.map(([field, label]) => gradeTarget[field] && <div key={field}><strong style={{ color: '#0F766E' }}>{label}</strong><p style={{ margin: '0.35rem 0 0', whiteSpace: 'pre-wrap' }}>{gradeTarget[field]}</p></div>) : <p style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{gradeTarget.ai_extracted_text || gradeTarget.content || 'No reflection text available.'}</p>}
            {gradeTarget.reflection_type === 'file' && gradeTarget.file_url && <a href={gradeTarget.file_url} target="_blank" rel="noopener noreferrer">Open {gradeTarget.file_name || 'uploaded reflection'}</a>}
          </div>
          <div style={{ display: 'grid', gap: 10, marginTop: 16 }}>
            {SCORE_FIELDS.map(([field, label]) => <label key={field} style={{ display: 'grid', gridTemplateColumns: '1fr 120px', alignItems: 'center', gap: 10 }}><span>{label} (0–20)</span><input type="number" min="0" max="20" value={scores[field]} onChange={event => setScores(current => ({ ...current, [field]: Math.max(0, Math.min(20, Number(event.target.value || 0))) }))} style={inputStyle} /></label>)}
            <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 800, borderTop: '1px solid #E2E8F0', paddingTop: 12 }}><span>Total</span><span>{Object.values(scores).reduce((total, value) => total + Number(value || 0), 0)} / 100</span></div>
            <label>Mentor feedback<textarea rows={4} value={feedback} onChange={event => setFeedback(event.target.value)} style={{ ...inputStyle, display: 'block', resize: 'vertical', marginTop: 5 }} /></label>
            <p style={{ margin: 0, color: '#64748B', fontSize: '0.8rem' }}>Saving records the administrator and grading timestamp. Regrading preserves the previous result in the event timeline.</p>
            <button onClick={saveGrade} disabled={grading} style={{ ...buttonStyle('#0F766E'), justifyContent: 'center' }}><Save size={16} />{grading ? 'Saving grade…' : 'Save grade'}</button>
          </div>
        </div>
      </div>}
    </section>
  );
};

export default ResearchStudyPanel;
