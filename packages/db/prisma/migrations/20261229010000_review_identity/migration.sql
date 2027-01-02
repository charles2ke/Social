ALTER TABLE posts ADD COLUMN approval_submission_id TEXT;
UPDATE posts
SET approval_submission_id = 'legacy:' || id
WHERE approval_status <> 'NONE';

ALTER TABLE post_events ADD COLUMN actor_id TEXT;

CREATE INDEX platform_publish_attempts_status_completed_at_idx
ON platform_publish_attempts (status, completed_at);
