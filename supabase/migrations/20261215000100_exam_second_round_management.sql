create table public.exam_subjects (
 id uuid primary key default gen_random_uuid(),
 name text not null check (length(btrim(name)) between 2 and 160),
 exam_date date,
 second_round_date date,
 max_score numeric(7,2) not null default 20 check (max_score > 0),
 pass_score numeric(7,2) not null default 10 check (pass_score >= 0 and pass_score <= max_score),
 auto_second_round_internal boolean not null default false,
 created_by uuid references auth.users(id) on delete set null,
 created_at timestamptz not null default now(),
 updated_at timestamptz not null default now()
);
create table public.exam_results (
 id uuid primary key default gen_random_uuid(),
 subject_id uuid not null references public.exam_subjects(id) on delete cascade,
 student_name text not null check (length(btrim(student_name)) between 2 and 200),
 student_code text,
 first_round_score numeric(7,2),
 first_round_status text not null check (first_round_status in ('passed','failed','absent')),
 second_round_score numeric(7,2),
 second_round_status text not null default 'not_required' check (second_round_status in ('not_required','pending','passed','failed')),
 auto_rule_applied boolean not null default false,
 notes text,
 created_by uuid references auth.users(id) on delete set null,
 created_at timestamptz not null default now(),
 updated_at timestamptz not null default now(),
 check (first_round_score is null or first_round_score >= 0),
 check (second_round_score is null or second_round_score >= 0)
);
create index exam_results_subject_idx on public.exam_results(subject_id);
create index exam_results_student_name_idx on public.exam_results using gin (to_tsvector('simple', student_name));
create index exam_results_pending_idx on public.exam_results(subject_id, second_round_status) where second_round_status = 'pending';
create table public.exam_result_audit (
 id bigint generated always as identity primary key,
 result_id uuid not null,
 subject_id uuid not null,
 action text not null check (action in ('insert','update')),
 old_data jsonb,
 new_data jsonb not null,
 changed_by uuid references auth.users(id) on delete set null,
 changed_at timestamptz not null default now()
);
create index exam_result_audit_result_idx on public.exam_result_audit(result_id, changed_at desc);
create or replace function public.apply_exam_second_round_rule()
returns trigger language plpgsql set search_path = public, pg_temp as $$
declare v_auto boolean; v_pass_score numeric(7,2); v_max_score numeric(7,2);
begin
 select auto_second_round_internal, pass_score, max_score
 into v_auto, v_pass_score, v_max_score
 from public.exam_subjects where id = new.subject_id;

 if new.first_round_score is not null then
   if new.first_round_score < 0 or new.first_round_score > v_max_score then
     raise exception 'First-round score is outside the subject score range';
   end if;
   new.first_round_status := case when new.first_round_score >= v_pass_score then 'passed' else 'failed' end;
 end if;

 if tg_op = 'UPDATE' then
   if old.second_round_score is distinct from new.second_round_score then
     if new.second_round_score is not null then
       if new.second_round_score < 0 or new.second_round_score > v_max_score then
         raise exception 'Second-round score is outside the subject score range';
       end if;
       new.second_round_status := case when new.second_round_score >= v_pass_score then 'passed' else 'failed' end;
       new.auto_rule_applied := false;
     elsif new.first_round_status in ('failed','absent') then
       new.second_round_status := 'pending';
       new.auto_rule_applied := false;
     else
       new.second_round_status := 'not_required';
       new.auto_rule_applied := false;
     end if;
     new.updated_at := now();
     return new;
   end if;
 end if;

 if new.first_round_status in ('failed','absent') then
   if v_auto then
     new.second_round_score := 10;
     new.second_round_status := 'passed';
     new.auto_rule_applied := true;
   else
     new.second_round_score := null;
     new.second_round_status := 'pending';
     new.auto_rule_applied := false;
   end if;
 else
   new.second_round_score := null;
   new.second_round_status := 'not_required';
   new.auto_rule_applied := false;
 end if;
 new.updated_at := now();
 return new;
end; $$;

create trigger exam_result_second_round_rule
before insert or update of subject_id, first_round_status, second_round_score on public.exam_results
for each row execute function public.apply_exam_second_round_rule();
create or replace function public.audit_exam_result_changes()
returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
 insert into public.exam_result_audit(result_id,subject_id,action,old_data,new_data,changed_by)
 values(new.id,new.subject_id,case when tg_op='INSERT' then 'insert' else 'update' end,
 case when tg_op='UPDATE' then to_jsonb(old) else null end,to_jsonb(new),auth.uid());
 return new;
end; $$;
create trigger exam_result_audit_log after insert or update on public.exam_results
for each row execute function public.audit_exam_result_changes();
alter table public.exam_subjects enable row level security;
alter table public.exam_results enable row level security;
alter table public.exam_result_audit enable row level security;
create policy "Platform admins manage exam subjects" on public.exam_subjects for all to authenticated
using ((select public.is_platform_admin())) with check ((select public.is_platform_admin()));
create policy "Platform admins manage exam results" on public.exam_results for all to authenticated
using ((select public.is_platform_admin())) with check ((select public.is_platform_admin()));
create policy "Platform admins read exam result audit" on public.exam_result_audit for select to authenticated
using ((select public.is_platform_admin()));
create policy "Platform admins write exam result audit" on public.exam_result_audit for insert to authenticated
with check ((select public.is_platform_admin()));
grant select,insert,update,delete on public.exam_subjects to authenticated;
grant select,insert,update,delete on public.exam_results to authenticated;
grant select,insert on public.exam_result_audit to authenticated;
grant usage,select on sequence public.exam_result_audit_id_seq to authenticated;
comment on table public.exam_subjects is 'Exam subjects and second-round rules.';
comment on table public.exam_results is 'First-round results and second-round decisions.';
comment on table public.exam_result_audit is 'Append-only audit trail for exam result changes.';
