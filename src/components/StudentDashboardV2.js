import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { auth as authApi, profile as profileApi, stats as statsApi } from '../services/api';
import { authStorage } from '../services/auth';
import ChatbotPage from './ChatbotPage';
import PastPapersPage from './PastPapersPage';
import VideosPage from './VideosPage';
import './student.css';

const StudentDashboardV2 = () => {
  const navigate = useNavigate();
  const storedUser = authStorage.getUser() || {};

  const [activeTab, setActiveTab] = useState('overview');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [isResetOpen, setIsResetOpen] = useState(false);
  const [profileMsg, setProfileMsg] = useState('');
  const [profileLoading, setProfileLoading] = useState(false);

  const [user, setUser] = useState({
    name: `${storedUser.firstName || ''} ${storedUser.lastName || ''}`.trim() || 'Student',
    email: storedUser.email || '',
    classLevel: storedUser.class_name || '9th',
  });

  const [profileForm, setProfileForm] = useState({
    firstName: storedUser.firstName || '',
    lastName: storedUser.lastName || '',
    class_name: storedUser.class_name || '',
    password: '',
  });

  const [platformStats, setPlatformStats] = useState({
    questions: 0,
    papers: 0,
    videos: 46,
    progress: 87,
    response_time: '2.1s'
  });

  const tabItems = [
    { id: 'overview', label: 'Overview', icon: '' },
    { id: 'chatbot', label: 'Chatbot', icon: '' },
    { id: 'papers', label: 'Past Papers', icon: '' },
    { id: 'videos', label: 'Videos', icon: '' },
    { id: 'progress', label: 'Progress', icon: '' },
    { id: 'profile', label: 'Profile', icon: '' },
  ];

  // ── Load platform stats on mount ───────────────────────────────────────────
  React.useEffect(() => {
    const fetchStats = async () => {
      try {
        const data = await statsApi.get();
        setPlatformStats(data);
      } catch (e) {
        console.error('Failed to load real stats:', e);
      }
    };
    fetchStats();
  }, []);

  const handleLogout = async () => {
    try { await authApi.logout(); } catch (_) {}
    authStorage.clear();
    navigate('/login');
  };

  const handleProfileSave = async (e) => {
    e.preventDefault();
    setProfileLoading(true);
    setProfileMsg('');
    try {
      const updateData = {};
      if (profileForm.firstName) updateData.firstName = profileForm.firstName;
      if (profileForm.lastName) updateData.lastName = profileForm.lastName;
      if (profileForm.class_name) updateData.class_name = profileForm.class_name;
      if (profileForm.password) updateData.password = profileForm.password;

      const data = await profileApi.update(updateData);
      authStorage.save(data);
      setUser({
        name: `${data.user.firstName} ${data.user.lastName}`,
        email: data.user.email,
        classLevel: data.user.class_name,
      });
      setProfileMsg('Profile updated successfully!');
      setProfileForm((prev) => ({ ...prev, password: '' }));
    } catch (err) {
      setProfileMsg(err.data?.error || 'Update failed.');
    } finally {
      setProfileLoading(false);
    }
  };

  return (
    <div className="std-shell">
      <aside className={`std-sidebar ${mobileNavOpen ? 'open' : ''}`}>
        <div className="std-brand">
          <span className="std-brand-icon">◉</span>
          <div>
            <strong>StudySphere</strong>
            <small>Student Panel</small>
          </div>
        </div>

        <nav className="std-nav">
          {tabItems.map((tab) => (
            <button
              key={tab.id}
              type="button"
              className={`std-nav-item ${activeTab === tab.id ? 'active' : ''}`}
              onClick={() => setActiveTab(tab.id)}
            >
              <span>{tab.icon}</span>
              {tab.label}
            </button>
          ))}
        </nav>
      </aside>

      {mobileNavOpen && (
        <button
          type="button"
          className="std-sidebar-overlay"
          onClick={() => setMobileNavOpen(false)}
          aria-label="Close navigation"
        />
      )}

      <section className="std-main">
        <header className="std-topbar">
          <div className="std-topbar-left">
            <button
              type="button"
              className="std-mobile-menu-btn"
              onClick={() => setMobileNavOpen(true)}
              aria-label="Open navigation"
            >
              Menu
            </button>
            <span className="std-dot" />
            <strong>{user.name}</strong>
          </div>
          <div className="std-topbar-actions">
            <button type="button" className="std-top-btn" onClick={() => setIsResetOpen(true)}>Change password</button>
            <button type="button" className="std-top-btn" onClick={handleLogout}>Logout</button>
          </div>
        </header>

        {activeTab === 'overview' && (
          <main className="std-content">
            <div className="std-content-head">
              <h1>Welcome...</h1>
              <p>Choose a tool below to continue your studies.</p>
            </div>
            <section className="std-quick">
              <button type="button" className="std-action-card" onClick={() => setActiveTab('chatbot')}>
                <div className="action-icon">💬</div>
                <div className="action-info">
                  <h3>Open AI Chatbot</h3>
                  <p>Ask questions and get instant help from your study notes.</p>
                </div>
              </button>
              
              <button type="button" className="std-action-card" onClick={() => setActiveTab('papers')}>
                <div className="action-icon">📄</div>
                <div className="action-info">
                  <h3>Past Papers</h3>
                  <p>View or download past papers and generate guess papers.</p>
                </div>
              </button>

              <button type="button" className="std-action-card" onClick={() => setActiveTab('videos')}>
                <div className="action-icon">🎥</div>
                <div className="action-info">
                  <h3>Browse Videos</h3>
                  <p>Watch curated YouTube lectures for your matric subjects.</p>
                </div>
              </button>
            </section>
          </main>
        )}

        {activeTab === 'chatbot' && <div className="std-embedded"><ChatbotPage /></div>}
        {activeTab === 'papers' && <div className="std-embedded"><PastPapersPage /></div>}
        {activeTab === 'videos' && <div className="std-embedded"><VideosPage /></div>}
        {activeTab === 'progress' && <div className="std-panel"><h2>Progress</h2><p>Your weekly activity is improving steadily. Keep consistency.</p></div>}
        {activeTab === 'profile' && <div className="std-panel"><h2>Profile</h2><p>{user.name} • {user.email} • Class {user.classLevel}</p><button type="button" className="std-quick-btn" onClick={() => setIsResetOpen(true)}>Edit Profile</button></div>}
      </section>

      {isResetOpen && (
        <div className="std-modal-backdrop" onClick={() => { setIsResetOpen(false); setProfileMsg(''); }}>
          <div className="std-modal" onClick={(e) => e.stopPropagation()}>
            <h3>Edit Profile</h3>
            <form onSubmit={handleProfileSave} className="std-form">
              <label>First Name</label>
              <input type="text" value={profileForm.firstName} onChange={(e) => setProfileForm((prev) => ({ ...prev, firstName: e.target.value }))} />
              <label>Last Name</label>
              <input type="text" value={profileForm.lastName} onChange={(e) => setProfileForm((prev) => ({ ...prev, lastName: e.target.value }))} />
              <label>Class</label>
              <select value={profileForm.class_name} onChange={(e) => setProfileForm((prev) => ({ ...prev, class_name: e.target.value }))}>
                <option value="9th">9th</option>
                <option value="10th">10th</option>
              </select>
              <label>New Password <small>(optional)</small></label>
              <input type="password" value={profileForm.password} onChange={(e) => setProfileForm((prev) => ({ ...prev, password: e.target.value }))} minLength={6} />
              {profileMsg && <p className={`std-msg ${profileMsg.includes('success') ? 'ok' : 'error'}`}>{profileMsg}</p>}
              <div className="std-form-actions">
                <button type="button" className="std-btn-ghost" onClick={() => { setIsResetOpen(false); setProfileMsg(''); }}>Cancel</button>
                <button type="submit" className="std-btn-solid" disabled={profileLoading}>{profileLoading ? 'Saving...' : 'Save Changes'}</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};

export default StudentDashboardV2;
