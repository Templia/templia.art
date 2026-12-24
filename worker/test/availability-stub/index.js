// Serves the e2e test's stub Airbnb calendar (see ../booking-e2e.mjs).
export default {
  fetch: () => fetch("http://localhost:8790/airbnb.ics"),
};
