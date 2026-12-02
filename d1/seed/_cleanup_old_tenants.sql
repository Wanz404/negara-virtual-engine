-- Hapus 8 tenant lama (seed kosong, 0 warga). republikkonoha dikecualikan eksplisit.
DELETE FROM citizen_properties WHERE tenant_id IN ('negerilawak','pulauordal','halucity','negarafomo','serikatnetizen','zonagabut','kepulauancuan','distrikdrama') AND tenant_id <> 'republikkonoha';
DELETE FROM poll_votes WHERE tenant_id IN ('negerilawak','pulauordal','halucity','negarafomo','serikatnetizen','zonagabut','kepulauancuan','distrikdrama') AND tenant_id <> 'republikkonoha';
DELETE FROM project_donations WHERE tenant_id IN ('negerilawak','pulauordal','halucity','negarafomo','serikatnetizen','zonagabut','kepulauancuan','distrikdrama') AND tenant_id <> 'republikkonoha';
DELETE FROM polls WHERE tenant_id IN ('negerilawak','pulauordal','halucity','negarafomo','serikatnetizen','zonagabut','kepulauancuan','distrikdrama') AND tenant_id <> 'republikkonoha';
DELETE FROM news_feed WHERE tenant_id IN ('negerilawak','pulauordal','halucity','negarafomo','serikatnetizen','zonagabut','kepulauancuan','distrikdrama') AND tenant_id <> 'republikkonoha';
DELETE FROM global_chat WHERE tenant_id IN ('negerilawak','pulauordal','halucity','negarafomo','serikatnetizen','zonagabut','kepulauancuan','distrikdrama') AND tenant_id <> 'republikkonoha';
DELETE FROM land_plots WHERE tenant_id IN ('negerilawak','pulauordal','halucity','negarafomo','serikatnetizen','zonagabut','kepulauancuan','distrikdrama') AND tenant_id <> 'republikkonoha';
DELETE FROM property_types WHERE tenant_id IN ('negerilawak','pulauordal','halucity','negarafomo','serikatnetizen','zonagabut','kepulauancuan','distrikdrama') AND tenant_id <> 'republikkonoha';
DELETE FROM citizens WHERE tenant_id IN ('negerilawak','pulauordal','halucity','negarafomo','serikatnetizen','zonagabut','kepulauancuan','distrikdrama') AND tenant_id <> 'republikkonoha';
DELETE FROM world_secrets WHERE tenant_id IN ('negerilawak','pulauordal','halucity','negarafomo','serikatnetizen','zonagabut','kepulauancuan','distrikdrama') AND tenant_id <> 'republikkonoha';
DELETE FROM world_states WHERE tenant_id IN ('negerilawak','pulauordal','halucity','negarafomo','serikatnetizen','zonagabut','kepulauancuan','distrikdrama') AND tenant_id <> 'republikkonoha';
