import { PageIntro } from '../components/PageIntro.tsx';

/** Placeholder route registered for focus links; the full explorer lands with the audiences page. */
export function AudiencesProfiles() {
  return (
    <PageIntro
      title="Audiences & Profiles"
      description="Segments, activations, targets, identity resolution, data graphs, calculated insights, and data actions defined in this org."
    />
  );
}
