-- Internal trigger only: no direct API execution.
revoke all on function public.trigger_courier_offer_push() from public, anon, authenticated;
