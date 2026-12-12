# Notion "Todos" data source schema (fetched 2026-12-12, schema only, no rows read)

Data source (collection) id: 41bce82f-6ee7-81f9-ba9d-000b2f1f0be5
Database page id: 41bce82f6ee78104b3b8c168a4376c71

| Notion property | Type | Values |
|---|---|---|
| Task | title | |
| Todo ID | auto_increment_id (unique_id in the public API) | integer |
| Kind | select | To do, Event, Bill, Tracking |
| Status | status | Not started, In progress, Waiting, Done (no Canceled) |
| Area | select | Work, Mentoring, Bills, Home, Shopping, Travel, Blog, Learning, Personal |
| Account | select | Personal, Work |
| Priority | select | High, Medium, Low |
| Due date | date (may be a range: start + end; is_datetime flag) | |
| Do date | date | |
| Completed on | date | |
| Waiting on | rich_text | |
| Needs attention | checkbox | |
| Notes | rich_text | |
| Source | multi_select | Calendar, Personal Gmail, Work Gmail, Claude task, Old page, Manual |
| Added by | select | You, Claude |
| Added on | created_time | |
| Link | url | (no target column in D1; drop, count how many had one) |
| Overdue | formula | (ignore) |

Mapping notes:
- Todo ID -> seq (preserve the number Sparsh knows). Detect collisions with existing seq values.
- Kind: To do->todo, Event->event, Bill->bill, Tracking->tracking.
- Status: Not started->not_started, In progress->in_progress, Waiting->waiting, Done->done.
- Source: Calendar->calendar, Personal Gmail->personal_gmail, Work Gmail->work_gmail, Claude task->claude_task, Manual->manual, Old page->(no equivalent; drop and count). Always add notion_import.
- Added by: You->sparsh (user_locked=1), Claude->claude.
- Due date range end -> event_end_at (events).
- Added on -> created_at.
