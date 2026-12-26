-- Day boundaries in the old counters were in Singapore time.
INSERT INTO funnel_buckets(starts_at,minutes,event,channel,count)
SELECT unixepoch(day,'-8 hours')*1000,1440,event,channel,count FROM funnel_daily;
DROP TABLE funnel_daily;
