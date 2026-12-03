'use client';

import { useState, useEffect } from 'react';
import Footer from '@/components/Footer';

export default function Home() {
  const [error, setError] = useState<string | null>(null);

  // Show errors passed back from the OAuth callbacks
  useEffect(() => {
    const errorMessage = new URLSearchParams(window.location.search).get('error');
    if (errorMessage) {
      setError(errorMessage);
    }
  }, []);

  const handleOrcidAuth = async () => {
    try {
      // The API route also sets a cookie tying the ORCID login to this browser
      const response = await fetch('/api/orcid/initiate', {
        method: 'GET',
        headers: { 'Accept': 'application/json' }
      });

      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(data.error || 'Failed to initiate ORCID authentication');
      }

      if (!data.authUrl) {
        throw new Error('No authorization URL in response');
      }

      // Redirect to the authorization URL
      window.location.href = data.authUrl;
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Failed to start ORCID authentication');
    }
  };

  return (
    <div className="min-vh-100 bg-light py-5">
      <div className="container">
        <div className="row justify-content-center">
          <div className="col-md-8 col-lg-6">
            <div className="card shadow-sm mb-4">
              <div className="card-body">
                <h1 className="text-center mb-4">Bluesky Scientific Verifier</h1>
                <p className="text-center text-muted mb-4">
                  This tool helps import your scientific credentials into Bluesky from trusted, verified third-party sources. The process involves two main steps:
                </p>
                <ol className="list-group list-group-numbered mb-4">
                  <li className="list-group-item">
                    <span className="fw-bold text-primary">ORCID Verification: </span>
                    Connect your ORCID account to verify your academic identity, publications, and affiliations.
                  </li>
                  <li className="list-group-item">
                    <span className="fw-bold text-primary">Bluesky Connection: </span>
                    Link your verified academic identity to your Bluesky account.
                  </li>
                </ol>
                <p className="text-center text-muted">
                  Once verified, your Bluesky profile will be marked as belonging to a verified academic, 
                  helping others identify credible scientific voices on the platform.
                </p>
              </div>
            </div>

            {error && (
              <div className="alert alert-danger mb-4" role="alert">
                {error}
              </div>
            )}

            <div className="card shadow-sm">
              <div className="card-body">
                <h2 className="text-center h4 mb-4">Step 1: Connect ORCID</h2>
                <p className="text-center text-muted mb-4">
                  Start by connecting your ORCID account. This will verify your academic identity, 
                  including your publications and institutional affiliations.
                </p>
                
                <button 
                  onClick={handleOrcidAuth} 
                  className="btn btn-primary w-100"
                >
                  Connect ORCID
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
      <Footer />
    </div>
  );
}
