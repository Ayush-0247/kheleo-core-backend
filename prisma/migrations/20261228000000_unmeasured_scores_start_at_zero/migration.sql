-- Unmeasured athletes start at zero instead of the synthetic 30 GTI / 50 component scores.
ALTER TABLE athlete_profiles
  ALTER COLUMN current_gti SET DEFAULT 0.00,
  ALTER COLUMN wearable_score SET DEFAULT 0.00,
  ALTER COLUMN match_perf_score SET DEFAULT 0.00;

-- Reset only rows that still hold the synthetic values and have nothing measured behind them.
-- Any other stored score is left as it is. The existing trigger queues leaderboard updates.
UPDATE athlete_profiles p
SET gti=0, current_gti=0, wearable_score=0, match_perf_score=0, updated_at=now()
WHERE p.current_gti IN (0,30) AND p.gti IN (0,30)
  AND p.wearable_score IN (0,50) AND p.match_perf_score IN (0,50)
  AND (p.current_gti>0 OR p.gti>0 OR p.wearable_score>0 OR p.match_perf_score>0)
  AND p.biomechanical_score=0 AND p.training_consistency_score=0 AND p.match_performance_score=0
  AND NOT EXISTS (SELECT 1 FROM drill_submissions d WHERE d.athlete_id=p.user_id)
  AND NOT EXISTS (SELECT 1 FROM wearable_sessions w WHERE w.athlete_id=p.user_id AND w.readings_count>0)
  AND NOT EXISTS (SELECT 1 FROM verified_match_results v WHERE p.user_id=ANY(v.participant_athlete_ids))
  AND NOT EXISTS (SELECT 1 FROM sport_passport_records r WHERE r.athlete_id=p.id AND r.total_matches>0);

-- Same view as 20261116000000_watch_score_policy, except that ONBOARDING_BASELINE scores zero.
-- Replacing a view clears its options, so security_invoker must be set again. Grants are kept.
CREATE OR REPLACE VIEW athlete_score_policy WITH (security_invoker = true) AS
WITH evidence AS (
  SELECT p.*,
    (SELECT MAX(w.hardware_observed_at) FROM wearable_sessions w
      WHERE w.athlete_id=p.user_id AND w.hardware_observed_at<=CURRENT_TIMESTAMP) AS latest_hardware_at,
    EXISTS (SELECT 1 FROM wearable_sessions w WHERE w.athlete_id=p.user_id
      AND w.hardware_observed_at >= CURRENT_TIMESTAMP - INTERVAL '24 hours'
      AND w.hardware_observed_at <= CURRENT_TIMESTAMP) AS watch_qualified,
    EXISTS (SELECT 1 FROM drill_submissions d WHERE d.athlete_id=p.user_id)
      OR COALESCE(p.biomechanical_score,0)>0 AS has_drill,
    EXISTS (SELECT 1 FROM wearable_sessions w WHERE w.athlete_id=p.user_id AND w.readings_count>0)
      OR COALESCE(p.training_consistency_score,0)>0 AS has_wearable,
    EXISTS (SELECT 1 FROM verified_match_results v
      JOIN brackets b ON b.id=v.bracket_id JOIN tournaments t ON t.id=b.tournament_id
      WHERE p.user_id=ANY(v.participant_athlete_ids) AND (p.primary_sport IS NULL OR t.sport=p.primary_sport))
      OR EXISTS (SELECT 1 FROM sport_passport_records r WHERE r.athlete_id=p.id
        AND r.total_matches>0 AND (p.primary_sport IS NULL OR r.sport=p.primary_sport))
      OR (COALESCE(p.match_performance_score,0)>0 AND p.match_performance_score<>50) AS has_match
  FROM athlete_profiles p
), weighted AS (
  SELECT e.*,
    LEAST(GREATEST(COALESCE(biomechanical_score,0),0),CASE WHEN watch_qualified THEN 100 ELSE 35 END)::float8 AS effective_biomechanical_score,
    (CASE WHEN has_drill THEN 0.35 ELSE 0 END + CASE WHEN has_wearable THEN 0.25 ELSE 0 END
      + CASE WHEN has_match THEN 0.40 ELSE 0 END)::numeric AS active_weight,
    CASE WHEN NOT has_drill AND NOT has_wearable AND NOT has_match
      THEN 'ONBOARDING_BASELINE' ELSE 'WEIGHTED' END AS calculation_mode
  FROM evidence e
)
SELECT w.*,
  CASE WHEN calculation_mode='ONBOARDING_BASELINE' THEN 0::float8
  WHEN biomechanical_score>35 THEN
    LEAST(100,GREATEST(0,ROUND((
      effective_biomechanical_score * CASE WHEN has_drill THEN ROUND(0.35/active_weight,4) ELSE 0 END
      + COALESCE(training_consistency_score,0) * CASE WHEN has_wearable THEN ROUND(0.25/active_weight,4) ELSE 0 END
      + COALESCE(match_performance_score,0) * CASE WHEN has_match THEN ROUND(0.40/active_weight,4) ELSE 0 END
    )::numeric,2)))::float8
  ELSE COALESCE(NULLIF(gti,0),current_gti,0)::float8 END AS effective_gti
FROM weighted w;
