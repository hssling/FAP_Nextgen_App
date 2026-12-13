-- Isolated research cohort, audit trail, and admin-only reflection grading.
-- This migration does not alter teacher_student_mappings.

create table if not exists public.research_studies (
  id uuid primary key default gen_random_uuid(),
  study_key text not null unique,
  title text not null,
  is_active boolean not null default true,
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now()
);

create table if not exists public.research_study_roster (
  id uuid primary key default gen_random_uuid(),
  study_id uuid not null references public.research_studies(id) on delete cascade,
  student_name text not null,
  registration_reference text,
  department text,
  listed_mentor_name text,
  source_mentor_email text,
  review_note text,
  student_profile_id uuid references public.profiles(id) on delete set null,
  mentor_profile_id uuid references public.profiles(id) on delete set null,
  match_method text,
  matched_at timestamptz,
  mentor_reviewed_at timestamptz,
  mentor_reviewed_by uuid references public.profiles(id) on delete set null,
  mentor_override_reason text,
  created_at timestamptz not null default now(),
  unique (study_id, student_name, registration_reference)
);

create table if not exists public.research_study_participants (
  study_id uuid not null references public.research_studies(id) on delete cascade,
  profile_id uuid not null references public.profiles(id) on delete cascade,
  participant_role text not null check (participant_role in ('student', 'teacher')),
  participant_code text not null,
  paired_mentor_id uuid references public.profiles(id) on delete set null,
  status text not null default 'active' check (status in ('active', 'withdrawn')),
  enrolled_at timestamptz not null default now(),
  withdrawn_at timestamptz,
  status_changed_at timestamptz not null default now(),
  status_changed_by uuid references public.profiles(id) on delete set null,
  created_by uuid references public.profiles(id) on delete set null,
  primary key (study_id, profile_id)
);

create table if not exists public.research_reflection_events (
  id bigint generated always as identity primary key,
  study_id uuid not null references public.research_studies(id) on delete cascade,
  reflection_id text not null,
  student_id uuid not null references public.profiles(id) on delete cascade,
  event_kind text not null check (event_kind in ('submitted', 'edited', 'graded', 'regraded', 'status_changed')),
  actor_id uuid references public.profiles(id) on delete set null,
  before_status text,
  after_status text,
  before_grade text,
  after_grade text,
  before_score integer,
  after_score integer,
  occurred_at timestamptz not null default now(),
  unique (study_id, reflection_id, event_kind, occurred_at)
);

create index if not exists research_roster_student_idx
  on public.research_study_roster (study_id, student_profile_id);
create index if not exists research_participants_profile_idx
  on public.research_study_participants (profile_id, status);
create index if not exists research_events_timeline_idx
  on public.research_reflection_events (study_id, occurred_at, student_id);
create index if not exists research_reflections_student_created_idx
  on public.reflections (student_id, created_at);

alter table public.reflections
  add column if not exists score_exploration integer not null default 0,
  add column if not exists score_voice integer not null default 0,
  add column if not exists score_description integer not null default 0,
  add column if not exists score_emotions integer not null default 0,
  add column if not exists score_analysis integer not null default 0,
  add column if not exists total_score integer generated always as (
    coalesce(score_exploration, 0) + coalesce(score_voice, 0) +
    coalesce(score_description, 0) + coalesce(score_emotions, 0) +
    coalesce(score_analysis, 0)
  ) stored,
  add column if not exists teacher_feedback text,
  add column if not exists grade text,
  add column if not exists status text not null default 'Pending',
  add column if not exists graded_by uuid references public.profiles(id) on delete set null,
  add column if not exists graded_at timestamptz,
  add column if not exists updated_at timestamptz not null default now();

-- Keep research tables private to administrators at both GRANT and RLS layers.
create or replace function private.is_fap_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.profiles p
    where p.id = auth.uid() and p.role = 'admin'
  );
$$;
revoke all on function private.is_fap_admin() from public, anon;
grant usage on schema private to authenticated;
grant execute on function private.is_fap_admin() to authenticated;

alter table public.research_studies enable row level security;
alter table public.research_study_roster enable row level security;
alter table public.research_study_participants enable row level security;
alter table public.research_reflection_events enable row level security;

drop policy if exists research_studies_admin_read on public.research_studies;
create policy research_studies_admin_read on public.research_studies
  for select to authenticated using (private.is_fap_admin());
drop policy if exists research_roster_admin_all on public.research_study_roster;
create policy research_roster_admin_all on public.research_study_roster
  for all to authenticated using (private.is_fap_admin()) with check (private.is_fap_admin());
drop policy if exists research_participants_admin_all on public.research_study_participants;
create policy research_participants_admin_all on public.research_study_participants
  for all to authenticated using (private.is_fap_admin()) with check (private.is_fap_admin());
drop policy if exists research_events_admin_read on public.research_reflection_events;
create policy research_events_admin_read on public.research_reflection_events
  for select to authenticated using (private.is_fap_admin());

revoke all on public.research_studies, public.research_study_roster,
  public.research_study_participants, public.research_reflection_events from anon;
revoke all on public.research_studies, public.research_study_roster,
  public.research_study_participants, public.research_reflection_events from authenticated;
grant select on public.research_studies to authenticated;
grant select, insert, update on public.research_study_roster to authenticated;
grant select, insert, update, delete on public.research_study_participants to authenticated;
grant select on public.research_reflection_events to authenticated;

-- Admins can read the study participants' existing reflection rows.
drop policy if exists research_admin_read_study_reflections on public.reflections;
create policy research_admin_read_study_reflections on public.reflections
  for select to authenticated using (
    private.is_fap_admin() and exists (
      select 1 from public.research_study_roster r
      join public.research_studies s on s.id = r.study_id and s.is_active
      where r.student_profile_id = reflections.student_id
        and exists (
          select 1 from public.research_study_participants rp
          where rp.study_id = r.study_id and rp.profile_id = r.student_profile_id
            and rp.status = 'active' and rp.participant_role = 'student'
        )
    )
  );

create or replace function private.capture_research_reflection_event()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_kind text;
  v_changed boolean := false;
  v_grade_changed boolean := false;
  v_student_id uuid;
  v_reflection_id text;
  v_occurred_at timestamptz;
begin
  if tg_op = 'INSERT' then
    v_student_id := new.student_id;
    v_reflection_id := new.id::text;
    v_kind := 'submitted';
    v_occurred_at := coalesce(new.created_at, now());
  else
    v_student_id := new.student_id;
    v_reflection_id := new.id::text;
    v_grade_changed := row(new.status, new.grade, new.total_score, new.teacher_feedback)
      is distinct from row(old.status, old.grade, old.total_score, old.teacher_feedback);
    v_changed := row(new.content, new.phase, new.gibbs_description, new.gibbs_feelings,
      new.gibbs_evaluation, new.gibbs_analysis, new.gibbs_conclusion, new.gibbs_action_plan,
      new.reflection_type, new.file_url)
      is distinct from row(old.content, old.phase, old.gibbs_description, old.gibbs_feelings,
      old.gibbs_evaluation, old.gibbs_analysis, old.gibbs_conclusion, old.gibbs_action_plan,
      old.reflection_type, old.file_url);
    if v_grade_changed then
      v_kind := case when coalesce(old.status, 'Pending') = 'Graded' then 'regraded'
        when coalesce(new.status, 'Pending') = 'Graded' then 'graded' else 'status_changed' end;
    elsif v_changed then
      v_kind := 'edited';
    else
      return new;
    end if;
    v_occurred_at := case when v_kind in ('graded', 'regraded')
      then coalesce(new.graded_at, new.updated_at, now()) else coalesce(new.updated_at, now()) end;
  end if;

  insert into public.research_reflection_events (
    study_id, reflection_id, student_id, event_kind, actor_id,
    before_status, after_status, before_grade, after_grade,
    before_score, after_score, occurred_at
  )
  select r.study_id, v_reflection_id, v_student_id, v_kind, auth.uid(),
    case when tg_op = 'UPDATE' then old.status else null end,
    new.status,
    case when tg_op = 'UPDATE' then old.grade else null end,
    new.grade,
    case when tg_op = 'UPDATE' then old.total_score else null end,
    new.total_score,
    v_occurred_at
  from public.research_study_roster r
  join public.research_studies s on s.id = r.study_id and s.is_active
  where r.student_profile_id = v_student_id and r.student_profile_id is not null
    and exists (
      select 1 from public.research_study_participants rp
      where rp.study_id = r.study_id and rp.profile_id = r.student_profile_id
        and rp.status = 'active' and rp.participant_role = 'student'
    )
  on conflict do nothing;
  return new;
end;
$$;
revoke all on function private.capture_research_reflection_event() from public, anon, authenticated;

create or replace function private.touch_research_reflection_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;
revoke all on function private.touch_research_reflection_updated_at() from public, anon, authenticated;

drop trigger if exists touch_research_reflection_updated_at on public.reflections;
create trigger touch_research_reflection_updated_at
  before update on public.reflections
  for each row execute function private.touch_research_reflection_updated_at();

drop trigger if exists capture_research_reflection_event on public.reflections;
create trigger capture_research_reflection_event
  after insert or update on public.reflections
  for each row execute function private.capture_research_reflection_event();

create or replace function private.backfill_research_reflection_history()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.participant_role <> 'student' then return new; end if;
  insert into public.research_reflection_events
    (study_id, reflection_id, student_id, event_kind, after_status, after_grade, after_score, occurred_at)
  select new.study_id, r.id::text, r.student_id, 'submitted', r.status, r.grade, r.total_score, coalesce(r.created_at, now())
  from public.reflections r where r.student_id = new.profile_id
  on conflict do nothing;
  insert into public.research_reflection_events
    (study_id, reflection_id, student_id, event_kind, after_status, after_grade, after_score, occurred_at)
  select new.study_id, r.id::text, r.student_id, 'graded', r.status, r.grade, r.total_score, r.graded_at
  from public.reflections r
  where r.student_id = new.profile_id and r.status = 'Graded' and r.graded_at is not null
  on conflict do nothing;
  return new;
end;
$$;
revoke all on function private.backfill_research_reflection_history() from public, anon, authenticated;
drop trigger if exists backfill_research_reflection_history on public.research_study_participants;
create trigger backfill_research_reflection_history
  after insert or update on public.research_study_participants
  for each row when (new.status = 'active')
  execute function private.backfill_research_reflection_history();

create or replace function public.admin_grade_research_reflection(
  p_reflection_id text,
  p_scores jsonb,
  p_feedback text
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_student_id uuid;
  v_total integer;
  v_grade text;
  v_score_exploration integer;
  v_score_voice integer;
  v_score_description integer;
  v_score_emotions integer;
  v_score_analysis integer;
begin
  if not private.is_fap_admin() then
    raise exception 'Administrator access is required.' using errcode = '42501';
  end if;
  if p_scores is null or jsonb_typeof(p_scores) <> 'object' then
    raise exception 'Scores are required.' using errcode = '22023';
  end if;
  if not (p_scores ?& array['score_exploration', 'score_voice', 'score_description', 'score_emotions', 'score_analysis'])
    or coalesce(p_scores->>'score_exploration', '') !~ '^([0-9]|1[0-9]|20)$'
    or coalesce(p_scores->>'score_voice', '') !~ '^([0-9]|1[0-9]|20)$'
    or coalesce(p_scores->>'score_description', '') !~ '^([0-9]|1[0-9]|20)$'
    or coalesce(p_scores->>'score_emotions', '') !~ '^([0-9]|1[0-9]|20)$'
    or coalesce(p_scores->>'score_analysis', '') !~ '^([0-9]|1[0-9]|20)$' then
    raise exception 'Each score must be between 0 and 20.' using errcode = '22023';
  end if;
  select r.student_id into v_student_id
  from public.reflections r where r.id::text = p_reflection_id;
  if not found then raise exception 'Reflection not found.' using errcode = 'P0002'; end if;
  if not exists (
    select 1 from public.research_study_roster sr
    join public.research_studies s on s.id = sr.study_id and s.is_active
    join public.research_study_participants rp
      on rp.study_id = sr.study_id and rp.profile_id = sr.student_profile_id
      and rp.status = 'active' and rp.participant_role = 'student'
    where sr.student_profile_id = v_student_id
  ) then raise exception 'Reflection is not part of the active research cohort.' using errcode = '42501'; end if;

  v_score_exploration := (p_scores->>'score_exploration')::integer;
  v_score_voice := (p_scores->>'score_voice')::integer;
  v_score_description := (p_scores->>'score_description')::integer;
  v_score_emotions := (p_scores->>'score_emotions')::integer;
  v_score_analysis := (p_scores->>'score_analysis')::integer;
  v_total := v_score_exploration + v_score_voice + v_score_description + v_score_emotions + v_score_analysis;
  v_grade := case when v_total >= 90 then 'A+' when v_total >= 80 then 'A'
    when v_total >= 70 then 'B' when v_total >= 60 then 'C' else 'D' end;

  update public.reflections set
    score_exploration = v_score_exploration,
    score_voice = v_score_voice,
    score_description = v_score_description,
    score_emotions = v_score_emotions,
    score_analysis = v_score_analysis,
    teacher_feedback = p_feedback,
    grade = v_grade,
    status = 'Graded',
    graded_at = now(),
    graded_by = auth.uid(),
    updated_at = now()
  where id::text = p_reflection_id;
  return v_grade;
end;
$$;
revoke all on function public.admin_grade_research_reflection(text, jsonb, text) from public, anon;
grant execute on function public.admin_grade_research_reflection(text, jsonb, text) to authenticated;


-- Seed the exact 77-person study roster from the updated FAIMER workbook.
-- Dr. Nalini's five rows use the confirmed Dr. Soumya K account already in the app.
insert into public.research_studies (study_key, title) values
  ('faimer_reflection_study', 'FAIMER Reflection Study')
on conflict (study_key) do update set title = excluded.title;

insert into public.research_study_roster
  (study_id, student_name, registration_reference, department, listed_mentor_name, source_mentor_email, review_note)
select s.id, v.student_name, v.registration_reference, v.department, v.listed_mentor_name, v.source_mentor_email, v.review_note
from public.research_studies s
cross join (values
  ('Aditya Anvekar', '5', 'Physiology', 'Dr. Tabassum Fathima', 'awktfathima@gmail.com', null),
  ('Dhruthi HS', '50', 'Physiology', 'Dr. Tabassum Fathima', 'awktfathima@gmail.com', null),
  ('Naresh G', '102', 'Physiology', 'Dr. Tabassum Fathima', 'awktfathima@gmail.com', null),
  ('Samanvitha B', '143', 'Physiology', 'Dr. Tabassum Fathima', 'awktfathima@gmail.com', null),
  ('Sthuti N Tumbadi', 'Old -144. new -171', 'Physiology', 'Dr. Tabassum Fathima', 'awktfathima@gmail.com', null),
  ('Vivek', '169', 'Physiology', 'Dr. Tabassum Fathima', 'awktfathima@gmail.com', 'Roll 169 also appears in another response; verify'),
  ('Aditya Singh', '7', 'Community Medicine', 'Dr Siddalingaiah H S', 'hssling@gmail.com', null),
  ('Dipak Gugale / Gugale Dipak Tanhaji', '39 / 56', 'Community Medicine', 'Dr Siddalingaiah H S', 'hssling@gmail.com', 'Multiple responses: verify roll number / identity'),
  ('nizamuddin Haveri', '110', 'Community Medicine', 'Dr Siddalingaiah H S', 'hssling@gmail.com', null),
  ('SAMPADA MALATESH KATAGI', 'Old(115) New(144)', 'Community Medicine', 'Dr Siddalingaiah H S', 'hssling@gmail.com', null),
  ('Subiya banu', '172', 'Community Medicine', 'Dr Siddalingaiah H S', 'hssling@gmail.com', null),
  ('Yashaswini P', '202', 'Community Medicine', 'Dr Siddalingaiah H S', 'hssling@gmail.com', 'Consent response corrected by user'),
  ('Akash gouda', '16', 'Anatomy', 'Dr G Krishna Kishore', 'krishnakishore.dev@gmail.com', null),
  ('Hemanth Kumar', '61', 'Anatomy', 'Dr G Krishna Kishore', 'krishnakishore.dev@gmail.com', null),
  ('Poornima D Kulkarni', '117', 'Anatomy', 'Dr G Krishna Kishore', 'krishnakishore.dev@gmail.com', null),
  ('Shreya N Shetty', '241 old, 154 new', 'Anatomy', 'Dr G Krishna Kishore', 'krishnakishore.dev@gmail.com', null),
  ('Suhas S Belavantanakoppa', '175(147)', 'Anatomy', 'Dr G Krishna Kishore', 'krishnakishore.dev@gmail.com', null),
  ('Ameer Hamzha khan', '18', 'Anaesthesia', 'Dr Panchakshari B G', 'drpanchaksharibg@gmail.com', null),
  ('Ifrah M Harapanhalli', '62', 'Anaesthesia', 'Dr Panchakshari B G', 'drpanchaksharibg@gmail.com', null),
  ('Poornima.K.M', '92 in first year 118 in second year', 'Anaesthesia', 'Dr Panchakshari B G', 'drpanchaksharibg@gmail.com', null),
  ('Shriparna Das', '155', 'Anaesthesia', 'Dr Panchakshari B G', 'drpanchaksharibg@gmail.com', null),
  ('Suman T A', '178', 'Anaesthesia', 'Dr Panchakshari B G', 'drpanchaksharibg@gmail.com', null),
  ('Anam R', '21', 'Biochemistry', 'Sachin', 'sachinbs326@gmail.com', null),
  ('Jeevan Sidharth M', '64', 'Biochemistry', 'Sachin', 'sachinbs326@gmail.com', null),
  ('Poorvi M', '119', 'Biochemistry', 'Sachin', 'sachinbs326@gmail.com', null),
  ('SHRIYA', 'Old 128 new 156', 'Biochemistry', 'Sachin', 'sachinbs326@gmail.com', null),
  ('Syeda samiya fathima', '179', 'Biochemistry', 'Sachin', 'sachinbs326@gmail.com', null),
  ('Anjali Kumari Ajay Singh', '22', 'Obg', 'Rekha Gurumurthy', 'drrekhaobg69@gmail.com', null),
  ('Kartikya', '69', 'Obg', 'Rekha Gurumurthy', 'drrekhaobg69@gmail.com', null),
  ('Poorvika C N Babu', '120', 'Obg', 'Rekha Gurumurthy', 'drrekhaobg69@gmail.com', null),
  ('SHWETHA K R', '157', 'Obg', 'Rekha Gurumurthy', 'drrekhaobg69@gmail.com', null),
  ('Tanmay Tyagi', '180', 'Obg', 'Rekha Gurumurthy', 'drrekhaobg69@gmail.com', null),
  ('Anjalie R', '23', 'Microbiology', 'DR.ROOPASHREE S', 'rupasrinivas.shree7@gmail.com', 'Roll 23 also appears for another mentee; verify'),
  ('Keerthi Shree S', '25M5681 / 72', 'Microbiology', 'DR.ROOPASHREE S', 'rupasrinivas.shree7@gmail.com', 'Multiple responses: verify roll number'),
  ('Pragya Pareek', '121', 'Microbiology', 'DR.ROOPASHREE S', 'rupasrinivas.shree7@gmail.com', null),
  ('Siddhant Jadhav', '158', 'Microbiology', 'DR.ROOPASHREE S', 'rupasrinivas.shree7@gmail.com', null),
  ('Tanushree V J', '182', 'Microbiology', 'DR.ROOPASHREE S', 'rupasrinivas.shree7@gmail.com', null),
  ('Anoushka Bhushan', '24', 'Community Medicine', 'Dr. Rangaswamy H V', 'hvrangaswamy54@gmail.com', null),
  ('Keerthishree H', '73', 'Community Medicine', 'Dr. Rangaswamy H V', 'hvrangaswamy54@gmail.com', null),
  ('Pramukh Jain V', '124', 'Community Medicine', 'Dr. Rangaswamy H V', 'hvrangaswamy54@gmail.com', null),
  ('Sneha S', '161', 'Community Medicine', 'Dr. Rangaswamy H V', 'hvrangaswamy54@gmail.com', null),
  ('Tarun kumar T L S', '183', 'Community Medicine', 'Dr. Rangaswamy H V', 'hvrangaswamy54@gmail.com', null),
  ('Anush mallik', '25', 'Psychiatry', 'Suha Riyaz', 'doctorknowledgegeek@gmail.com', null),
  ('Komal choudhary', '75', 'Psychiatry', 'Suha Riyaz', 'doctorknowledgegeek@gmail.com', null),
  ('Prarthana TG', '125', 'Psychiatry', 'Suha Riyaz', 'doctorknowledgegeek@gmail.com', null),
  ('Snehal', '162 / 135/162', 'Psychiatry', 'Suha Riyaz', 'doctorknowledgegeek@gmail.com', 'Multiple responses: verify roll number'),
  ('Thaneesha Anjum R', '187', 'Psychiatry', 'Suha Riyaz', 'doctorknowledgegeek@gmail.com', null),
  ('Ashwin C A', '29', 'Community Medicine', 'Dr Sowjanya D', 'sowjanyad1199@gmail.com', null),
  ('Lavanya S A', '81', 'Community Medicine', 'Dr Sowjanya D', 'sowjanyad1199@gmail.com', null),
  ('R Yashas', '132', 'Community Medicine', 'Dr Sowjanya D', 'sowjanyad1199@gmail.com', null),
  ('Sophia Zeya', '136/163', 'Community Medicine', 'Dr Sowjanya D', 'sowjanyad1199@gmail.com', null),
  ('Thommandra Jane Shirley', '188', 'Community Medicine', 'Dr Sowjanya D', 'sowjanyad1199@gmail.com', null),
  ('B Nandan', '23', 'Pathology', 'Dr Soumya K', 'drsoumyakaup@gmail.com', 'Roll 23 also appears for another mentee; verify'),
  ('Leniyashree Y P', '82', 'Pathology', 'Dr Soumya K', 'drsoumyakaup@gmail.com', null),
  ('Raghavi T N', '133', 'Pathology', 'Dr Soumya K', 'drsoumyakaup@gmail.com', null),
  ('Spoorthi Savadi', '165', 'Pathology', 'Dr Soumya K', 'drsoumyakaup@gmail.com', null),
  ('Veditha A P', '192', 'Pathology', 'Dr Soumya K', 'drsoumyakaup@gmail.com', null),
  ('B Naziya Husna', '30', 'Ent', 'Dr savitha Balakrishna', 'savisarijan1@gmail.com', null),
  ('M B SURYANAG', '83', 'Ent', 'Dr savitha Balakrishna', 'savisarijan1@gmail.com', null),
  ('Riddhima Mishra', '134', 'Ent', 'Dr savitha Balakrishna', 'savisarijan1@gmail.com', null),
  ('Spoorti Sadashiv Kumbar', '166', 'Ent', 'Dr savitha Balakrishna', 'savisarijan1@gmail.com', null),
  ('Vidya S B', '193', 'Ent', 'Dr savitha Balakrishna', 'savisarijan1@gmail.com', null),
  ('Chaitanya s h', '36', 'Forensic Medicine', 'Dr M M Husain', 'seekmanzoor@gmail.com', null),
  ('M D Vaishnavi', '84', 'Forensic Medicine', 'Dr M M Husain', 'seekmanzoor@gmail.com', null),
  ('Saanvi H Hegde', '136', 'Forensic Medicine', 'Dr M M Husain', 'seekmanzoor@gmail.com', null),
  ('Srishti.R', '167', 'Forensic Medicine', 'Dr M M Husain', 'seekmanzoor@gmail.com', null),
  ('Vinay C S', '196', 'Forensic Medicine', 'Dr M M Husain', 'seekmanzoor@gmail.com', null),
  ('Deepthishree K Raj', '44', 'Psychiatry', 'Dr Sandeep M R', 'jnv.sandeep@gmail.com', null),
  ('Mithun k s', '98', 'Psychiatry', 'Dr Sandeep M R', 'jnv.sandeep@gmail.com', null),
  ('Sabeera khanum', '137', 'Psychiatry', 'Dr Sandeep M R', 'jnv.sandeep@gmail.com', null),
  ('Srushti Amul Sarade', 'Old-142 , New-169', 'Psychiatry', 'Dr Sandeep M R', 'jnv.sandeep@gmail.com', 'New roll 169 also appears for another mentee; verify'),
  ('Vinuta', '198', 'Psychiatry', 'Dr Sandeep M R', 'jnv.sandeep@gmail.com', null),
  ('Dhanush shetty', '46', 'Pathology', 'Dr. Gireesh V A', 'giripatho2021@gmail.com', null),
  ('Mounya Sri Aluri', '99', 'Pathology', 'Dr. Gireesh V A', 'giripatho2021@gmail.com', null),
  ('Saleem', '206', 'Pathology', 'Dr. Gireesh V A', 'giripatho2021@gmail.com', null),
  ('Stayn Mac Dalmeida', '170 / Old roll no: 143, New roll no: 170', 'Pathology', 'Dr. Gireesh V A', 'giripatho2021@gmail.com', 'Multiple responses: verify roll number'),
  ('Vinuta Kaladagi', '197', 'Pathology', 'Dr. Gireesh V A', 'giripatho2021@gmail.com', null)
) as v(student_name, registration_reference, department, listed_mentor_name, source_mentor_email, review_note)
where s.study_key = 'faimer_reflection_study'
on conflict (study_id, student_name, registration_reference) do nothing;
