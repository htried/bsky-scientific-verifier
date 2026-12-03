'use client';

import { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import Footer from '@/components/Footer';

interface VerificationData {
  orcidId: string;
  name: string;
  institutions: string[];
  numPublications: number;
  status: string;
  handle?: string;
  did?: string;
  publicationYears?: number[];
  publicationTypes?: string[];
  publicationTitles?: string[];
  publicationJournals?: string[];
  // Label values the backend will emit, computed from the stored ORCID record
  labels: string[];
}

const LABEL_DISPLAY: Record<string, { text: string; className: string }> = {
  'verified-scientist': { text: 'Verified Scientist 🔬', className: 'bg-primary' },
  'publications-gte-twofifty': { text: '250+ Publications 📚', className: 'bg-info' },
  'publications-onehundred-twofifty': { text: '100-249 Publications 📚', className: 'bg-info' },
  'publications-fifty-ninetynine': { text: '50-99 Publications 📚', className: 'bg-info' },
  'publications-ten-fortynine': { text: '10-49 Publications 📚', className: 'bg-info' },
  'publications-one-nine': { text: '1-9 Publications 📚', className: 'bg-info' },
  'publication-years-gte-twenty': { text: '20+ Years Publishing 📅', className: 'bg-success' },
  'publication-years-ten-nineteen': { text: '10-19 Years Publishing 📅', className: 'bg-success' },
  'publication-years-five-nine': { text: '5-9 Years Publishing 📅', className: 'bg-success' },
  'publication-years-zero-four': { text: '0-4 Years Publishing 📅', className: 'bg-success' }
};

const ACTION_MESSAGES = {
  add: { success: 'Labels added successfully!', failure: 'Failed to add labels' },
  update: { success: 'Labels updated successfully!', failure: 'Failed to update labels' },
  delete: { success: 'Labels removed successfully!', failure: 'Failed to remove labels' }
} as const;

export default function VerifiedPage() {
  const [verificationData, setVerificationData] = useState<VerificationData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const router = useRouter();

  // Load the verification bound to this browser's label token (an httpOnly cookie)
  useEffect(() => {
    const loadVerification = async () => {
      try {
        const response = await fetch('/api/verification?stage=verified', { cache: 'no-store' });
        const data = await response.json();
        if (!response.ok) {
          throw new Error(data.error || 'Failed to load verification');
        }
        setVerificationData(data);
      } catch (error) {
        setError(error instanceof Error ? error.message : 'Failed to load verification');
      }
    };
    loadVerification();
  }, []);

  // Only the action is sent; the backend decides which DID and labels it applies to
  const handleLabels = async (action: keyof typeof ACTION_MESSAGES) => {
    if (!verificationData) return;

    setIsSubmitting(true);
    try {
      const response = await fetch('/api/labels', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ action })
      });

      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || ACTION_MESSAGES[action].failure);
      }

      // Show success message
      alert(ACTION_MESSAGES[action].success);
    } catch (error) {
      setError(error instanceof Error ? error.message : ACTION_MESSAGES[action].failure);
    } finally {
      setIsSubmitting(false);
    }
  };

  const formatPublicationType = (type: string) =>
    type.replace(/-/g, ' ').replace(/\b\w/g, l => l.toUpperCase());

  const validYears = (verificationData?.publicationYears || []).map(Number).filter(year => !isNaN(year));

  if (error) {
    return (
      <div className="min-vh-100 bg-light py-5">
        <div className="container">
          <div className="card shadow-sm">
            <div className="card-body">
              <h2 className="text-danger mb-4">Error</h2>
              <p className="text-muted mb-4">{error}</p>
              <button
                onClick={() => router.push('/')}
                className="btn btn-primary"
              >
                Return to Home
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (!verificationData) {
    return (
      <div className="min-vh-100 bg-light py-5">
        <div className="container">
          <div className="card shadow-sm">
            <div className="card-body text-center">
              <div className="spinner-border text-primary" role="status">
                <span className="visually-hidden">Loading...</span>
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-vh-100 bg-light py-5">
      <div className="container">
        <div className="card shadow-sm">
          <div className="card-body">
            <h2 className="text-center mb-4">Verification Complete! 🎉</h2>
            <p className="text-center text-muted mb-5">
              Congratulations! Your Bluesky account has been successfully linked to your verified academic identity.
              Click the button below to add, delete, or refresh scientific verification labels on your Bluesky profile.
            </p>
            
            <div className="row g-4">
              {/* ORCID Section */}
              <div className="col-12">
                <div className="card h-100">
                  <div className="card-body">
                    <h3 className="h5 mb-3">Verified ORCID Profile</h3>
                    <div className="bg-light p-4 rounded">
                      <p className="mb-1">ID: <code className="text-primary">{verificationData.orcidId}</code></p>
                      <p className="mb-0">Name: <span className="text-primary">{verificationData.name}</span></p>
                    </div>
                  </div>
                </div>
              </div>

              {verificationData.institutions && verificationData.institutions.length > 0 && (
                <div className="col-12">
                  <div className="card h-100">
                    <div className="card-body">
                      <h3 className="h5 mb-3">Institutions</h3>
                      <div className="bg-light p-4 rounded">
                        <p className="text-muted mb-0">
                          {typeof verificationData.institutions === 'string' 
                            ? verificationData.institutions 
                            : verificationData.institutions.join(', ')}
                        </p>
                      </div>
                    </div>
                  </div>
                </div>
              )}

              <div className="col-12">
                <div className="card h-100">
                  <div className="card-body">
                    <h3 className="h5 mb-3">Publications</h3>
                    <div className="bg-light p-4 rounded">
                      <p className="text-muted mb-3">{verificationData.numPublications} publications found</p>
                      
                      {validYears.length > 0 && (
                        <div className="mt-3">
                          <h5 className="h6 mb-2">Publication Years</h5>
                          <p className="text-muted">
                            - Earliest published work: {Math.min(...validYears)}
                            <br />
                            - Latest published work: {Math.max(...validYears)}
                          </p>
                        </div>
                      )}

                      {verificationData.publicationTypes && verificationData.publicationTypes.length > 0 && (
                        <div className="mt-3">
                          <h5 className="h6 mb-2">Publication Types</h5>
                          <p className="text-muted">
                            {verificationData.publicationTypes.map(formatPublicationType).join(', ')}
                          </p>
                        </div>
                      )}

                      {verificationData.publicationTitles && verificationData.publicationTitles.length > 0 && (
                        <div className="mt-3">
                          <h5 className="h6 mb-2">Recent Publications</h5>
                          <ul className="list-unstyled text-muted">
                            {verificationData.publicationTitles.slice(0, 5).map((title, index) => (
                              <li key={index} className="mb-2">
                               - {title}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}

                      {verificationData.publicationJournals && verificationData.publicationJournals.length > 0 && (
                        <div className="mt-3">
                          <h5 className="h6 mb-2">Recent Publication Venues</h5>
                          <ul className="list-unstyled text-muted">
                            {verificationData.publicationJournals.slice(0, 5).map((journal, index) => (
                              <li key={index} className="mb-2">
                               - {journal}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              </div>

              {/* Bluesky Section */}
              <div className="col-12">
                <div className="card h-100">
                  <div className="card-body">
                    <h3 className="h5 mb-3">Connected Bluesky Account</h3>
                    <div className="bg-light p-4 rounded">
                      <p className="mb-1">Handle: <code className="text-primary">{verificationData.handle}</code></p>
                      <p className="mb-0">DID: <code className="text-primary">{verificationData.did}</code></p>
                    </div>
                  </div>
                </div>
              </div>

              {/* Labels Preview Section */}
              <div className="col-12">
                <div className="card h-100">
                  <div className="card-body">
                    <h3 className="h5 mb-3">Labels To Be Added To Your Bluesky Profile</h3>
                    <div className="bg-light p-4 rounded">
                      <div className="d-flex flex-wrap gap-2">
                        {verificationData.labels.map(label => (
                          <span key={label} className={`badge ${LABEL_DISPLAY[label]?.className || 'bg-secondary'}`}>
                            {LABEL_DISPLAY[label]?.text || label}
                          </span>
                        ))}
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              {/* Action Buttons */}
              <div className="col-12">
                <div className="d-grid gap-4">
                  <div>
                    <button
                      onClick={() => handleLabels('add')}
                      disabled={isSubmitting}
                      className="btn btn-primary w-100"
                    >
                      Add Labels to Bluesky
                    </button>
                    <p className="text-muted text-center mt-2 small">
                      This will add verification labels to your Bluesky profile, making your academic credentials visible to others.
                    </p>
                  </div>

                  <div className="d-flex gap-3">
                    <button
                      onClick={() => handleLabels('update')}
                      disabled={isSubmitting}
                      className="btn btn-outline-primary flex-grow-1"
                    >
                      Refresh Labels
                    </button>
                    <button
                      onClick={() => handleLabels('delete')}
                      disabled={isSubmitting}
                      className="btn btn-outline-danger flex-grow-1"
                    >
                      Remove Labels
                    </button>
                  </div>
                  <p className="text-muted text-center small">
                    Use these buttons to update or remove your verification labels at any time.
                  </p>
                </div>
              </div>

              {/* Return to Home Button */}
              <div className="col-12">
                <div className="d-grid">
                  <button
                    onClick={() => router.push('/')}
                    className="btn btn-outline-secondary"
                  >
                    Return to Home
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
      <Footer />
    </div>
  );
} 