use chatcmd_runtime::{OperationContext, RuntimeError, RuntimeResult};
use serde_json::Value;

use super::{RuntimeHost, completion_report::CompleteInput, parse};

impl RuntimeHost {
    pub(super) async fn complete_agent_turn(
        &self,
        context: &OperationContext,
        arguments: Value,
    ) -> RuntimeResult<Value> {
        let input: CompleteInput = parse(arguments)?;
        if let (Some(task_id), Some(turn_id)) =
            (context.task_id.as_deref(), context.turn_id.as_deref())
            && self.activities.has_active_turn(task_id, turn_id)
        {
            crate::log_helper::log_issue(
                file!(),
                line!(),
                &format!(
                    "active_tools_running: agent_turn_complete rejected; taskId={task_id}; turnId={turn_id}"
                ),
            );
            return Err(RuntimeError::new(
                "active_tools_running",
                "one or more tools are still running in this turn; wait for them to finish before completing the turn",
            ));
        }
        if input.content.trim().is_empty() {
            return Err(RuntimeError::new(
                "final_response_required",
                "final content must not be empty",
            ));
        }
        self.ensure_subagents_finished(context).await?;
        let quality = self.normalize_completion_report(context, &input).await;
        // Persist metadata first so readers of the subsequent final answer see its outcome.
        self.persist_completion_report(context, &quality).await;
        let saved = self
            .save_agent_event(
                context,
                "completed",
                &input.content,
                input.suggested_title.as_deref(),
            )
            .await;
        let result = match saved {
            Ok(result) => result,
            Err(error) => {
                if let Some(task_id) = context.task_id.as_deref()
                    && let Err(restore_error) = sqlx::query("UPDATE tasks SET status='running' WHERE id=? AND status='completed' AND EXISTS(SELECT 1 FROM subagent_runs WHERE child_task_id=? AND status='running')")
                        .bind(task_id).bind(task_id).execute(self.repository.pool()).await
                {
                    tracing::error!(%restore_error, %task_id, "failed to restore child task after final report write failure");
                }
                return Err(error);
            }
        };
        if let Some(task_id) = context.task_id.as_deref()
            && !self.finish_subagent_for_child(task_id, "completed").await?
        {
            return Err(RuntimeError::new(
                "subagent_lease_lost",
                "child completion rejected because another terminal transition won",
            ));
        }
        self.demote_immediate_messages(context).await?;
        let mut result = result;
        result["qualityReport"] = quality;
        Ok(result)
    }
}
