/**
 * TNF 2026 Tournament Seed - Core Logic
 *
 * Reads the 2026 TNF registration workbook and seeds a tournament scaffold
 * with categories, courts, players, and approved registrations.
 */

import path from 'node:path';
import XLSX from 'xlsx';
import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  getDocs,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
  type Firestore,
} from 'firebase/firestore';
import { seedGlobalPlayer } from './helpers';
import { BracketsManager } from 'brackets-manager';
import { ClientFirestoreStorage } from './brackets-storage';

type PlayerGender = 'male' | 'female';

interface StoredParticipant { id: number | string; name: string; }
interface StoredMatch {
  id: number | string;
  round_id?: number;
  group_id?: number;
  number?: number;
  opponent1?: { id?: number | null } | null;
  opponent2?: { id?: number | null } | null;
}

interface CategoryInfo {
  id: string;
  key: string;
  name: string;
}

interface RawParticipant {
  name: string;
  email: string;
  phone: string;
  city: string;
  level: string;
}

interface RawRegistration {
  categoryKey: string;
  participants: RawParticipant[];
  entryId: string;
  seed: number | null;
}

interface ParsedRegistration {
  categoryKey: string;
  participants: SeedParticipant[];
  entryId: string;
  seed: number | null;
}

interface SeedParticipant extends RawParticipant {
  seedEmail: string;
}

interface CategorySeedConfig {
  key: string;
  name: string;
  type: 'singles' | 'doubles' | 'mixed_doubles';
  gender: 'men' | 'women' | 'mixed' | 'open';
  format?: 'single_elimination' | 'pool_to_elimination';
  selectColumn: number;
  dataStartColumn: number;
}

export interface TNF2026SeedConfig {
  db: Firestore;
  adminId: string;
  orgId?: string;
  organizerIds?: string[];
  tournamentName?: string;
  workbookPath?: string;
  startDate?: Date;         // fixed start date (takes priority over startDateOffset)
  startDateOffset?: number;
}

export const TNF_2026_ORG_NAME = 'Tamilnadu Foundation (TNF)';
export const TNF_2026_ORG_SLUG = 'tnf';
export const TNF_2026_TOURNAMENT_NAME = 'TNF Badminton - 2026';
export const TNF_2026_WORKBOOK_FILENAME = 'TNF_Final_List_2026.xlsx';

const TNF_2026_WOMENS_DOUBLES_CORRECTIONS: ReadonlyArray<{
  participants: [RawParticipant, RawParticipant];
  seed: number;
}> = [
  {
    participants: [
      {
        name: 'Melanie Arteman',
        email: 'player-fbddfc34@example.com',
        phone: '5555556201',
        city: 'Peoria',
        level: 'Intermediate',
      },
      {
        name: 'Donna Shippy',
        email: 'player-8fb7ef59@example.com',
        phone: '5555559356',
        city: 'Peoria',
        level: 'Intermediate',
      },
    ],
    seed: 1,
  },
  {
    participants: [
      {
        name: 'Kavitha Vengala',
        email: 'player-5bf40ab4@example.com',
        phone: '5555558652',
        city: 'Normal',
        level: 'Intermediate',
      },
      {
        name: 'Nikitha Nelakuditi',
        email: 'player-5bf40ab4@example.com',
        phone: '5555556859',
        city: 'Normal',
        level: 'Intermediate',
      },
    ],
    seed: 2,
  },
  {
    participants: [
      {
        name: 'Shrushti Sawant',
        email: 'player-5552a8d1@example.com',
        phone: '5555554751',
        city: 'Chicago',
        level: 'Intermediate',
      },
      {
        name: 'Keerthika Vijayakumar',
        email: 'player-9485c5c4@example.com',
        phone: '5555556630',
        city: 'Chicago',
        level: 'Intermediate',
      },
    ],
    seed: 3,
  },
  {
    participants: [
      {
        name: 'Suma Sri',
        email: 'player-cfd3b508@example.com',
        phone: '5555558299',
        city: 'Peoria',
        level: 'Intermediate',
      },
      {
        name: 'Keya Gandhi',
        email: 'player-cfd3b508@example.com',
        phone: '5555558299',
        city: 'Peoria',
        level: 'Intermediate',
      },
    ],
    seed: 4,
  },
  {
    participants: [
      {
        name: 'Levanshia Anthonysamy',
        email: 'player-1b1d76f8@example.com',
        phone: '5555556885',
        city: 'Normal',
        level: 'Intermediate',
      },
      {
        name: 'Bhavana Sivakumar',
        email: 'player-14160cb7@example.com',
        phone: '5555559213',
        city: 'Bloomington',
        level: 'Intermediate',
      },
    ],
    seed: 5,
  },
  {
    participants: [
      {
        name: 'Kirthika Chockalingam',
        email: 'player-63e53807@example.com',
        phone: '5555559919',
        city: 'Bloomington',
        level: 'Intermediate',
      },
      {
        name: 'Akshaya Ramamoorthi',
        email: 'player-5bd4c60c@example.com',
        phone: '5555557519',
        city: 'Bloomington',
        level: 'Intermediate',
      },
    ],
    seed: 6,
  },
  {
    participants: [
      {
        name: 'Ritika Panthula',
        email: 'player-90254d34@example.com',
        phone: '5555558613',
        city: 'Bloomington',
        level: 'Beginner',
      },
      {
        name: 'Deepthi Rajagopal',
        email: 'player-94e3b1e7@example.com',
        phone: '5555557506',
        city: 'Bloomington',
        level: 'Beginner',
      },
    ],
    seed: 7,
  },
  {
    participants: [
      {
        name: 'Mohana Anandhan',
        email: 'player-ac071218@example.com',
        phone: '5555550641',
        city: 'Bloomington',
        level: 'Beginner',
      },
      {
        name: 'Anitha Rajendran',
        email: 'player-ac071218@example.com',
        phone: '5555559749',
        city: 'Bloomington',
        level: 'Beginner',
      },
    ],
    seed: 8,
  },
  {
    participants: [
      {
        name: 'Aruna Ravichandran',
        email: 'player-257ae198@example.com',
        phone: '5555554027',
        city: 'BLOOMINGTON',
        level: 'Beginner',
      },
      {
        name: 'Shiwangee Samant',
        email: 'player-1a23a6dc@example.com',
        phone: '5555556607',
        city: 'Normal',
        level: 'Beginner',
      },
    ],
    seed: 9,
  },
  {
    participants: [
      {
        name: 'Jaishree Arun',
        email: 'player-343754d9@example.com',
        phone: '5555550477',
        city: 'Bloomington',
        level: 'Beginner',
      },
      {
        name: 'Devi Shakthi',
        email: 'player-a16e8423@example.com',
        phone: '5555554657',
        city: 'Bloomington',
        level: 'Beginner',
      },
    ],
    seed: 10,
  },
  {
    participants: [
      {
        name: 'Lakshmi Balakrishnan',
        email: 'player-e85669c8@example.com',
        phone: '5555550179',
        city: 'bloomington',
        level: 'Beginner',
      },
      {
        name: 'Alaghu shree Ganaesh latha',
        email: 'player-cba55c66@example.com',
        phone: '5555557589',
        city: 'Bloomington',
        level: 'Beginner',
      },
    ],
    seed: 11,
  },
  {
    participants: [
      {
        name: 'Lakshmi Priya Velraj',
        email: 'player-96c3bace@example.com',
        phone: '5555558069',
        city: 'Bloomington',
        level: 'Beginner',
      },
      {
        name: 'Lavanya Shanmugam',
        email: 'player-972531d1@example.com',
        phone: '5555554632',
        city: 'Bloomington',
        level: 'Beginner',
      },
    ],
    seed: 12,
  },
  {
    participants: [
      {
        name: 'Indu Kishore',
        email: 'player-f0c3323d@example.com',
        phone: '5555553504',
        city: 'Bloomington',
        level: 'Beginner',
      },
      {
        name: 'Vinodhini Nirmal',
        email: 'player-2f8425c8@example.com',
        phone: '5555553504',
        city: 'Bloomington',
        level: 'Beginner',
      },
    ],
    seed: 13,
  },
  {
    participants: [
      {
        name: 'Pallavi Patel',
        email: 'player-cc44c855@example.com',
        phone: '5555553590',
        city: 'Bloomington',
        level: 'Beginner',
      },
      {
        name: 'Saheli Sheth',
        email: 'player-03c1f2d1@example.com',
        phone: '5555551665',
        city: 'Bloomington',
        level: 'Beginner',
      },
    ],
    seed: 14,
  },
  {
    participants: [
      {
        name: 'Ramya Sengottaiyan',
        email: 'player-df3af19f@example.com',
        phone: '5555553302',
        city: 'Bloomington',
        level: 'Beginner',
      },
      {
        name: 'Kripa Nagarajan',
        email: 'player-36e37473@example.com',
        phone: '5555557816',
        city: 'Bloomington',
        level: 'Beginner',
      },
    ],
    seed: 15,
  },
] as const;

const TNF_2026_MENS_DOUBLES_CORRECTIONS: ReadonlyArray<{
  participants: [RawParticipant, RawParticipant];
  seed: number;
}> = [
  {
    participants: [
      { name: 'Kavin KK', email: 'player-6a8d1176@example.com', phone: '5555555385', city: 'Bloomington', level: 'Advanced' },
      { name: 'Pritesh Pitti', email: 'player-8c24f5ca@example.com', phone: '5555551597', city: 'Bloomington', level: 'Advanced' },
    ],
    seed: 1,
  },
  {
    participants: [
      { name: 'Dhrumil Trivedi', email: 'player-254ebb0b@example.com', phone: '5555553132', city: 'Peoria', level: 'Advanced' },
      { name: 'Sudhan Sekar', email: 'player-aeea9834@example.com', phone: '5555557667', city: 'Peoria', level: 'Advanced' },
    ],
    seed: 2,
  },
  {
    participants: [
      { name: 'Tejas Mayavanshi', email: 'player-87d6991c@example.com', phone: '5555554736', city: 'Normal', level: 'Intermediate' },
      { name: 'Divaspathi Bhat', email: 'player-5296049f@example.com', phone: '5555555576', city: 'Normal', level: 'Intermediate' },
    ],
    seed: 3,
  },
  {
    participants: [
      { name: 'Ramkumar Vaithilingam', email: 'player-92f84971@example.com', phone: '5555556837', city: 'Bloomington', level: 'Advanced' },
      { name: 'Sakthinesan Somanathan', email: 'player-e0a43795@example.com', phone: '5555557889', city: 'Bloomington', level: 'Advanced' },
    ],
    seed: 4,
  },
  {
    participants: [
      { name: 'Himesh Reddivari', email: 'player-d5545264@example.com', phone: '5555550772', city: 'Peoria', level: 'Beginner' },
      { name: 'Arjun C', email: 'player-a09ad0b9@example.com', phone: '5555556569', city: 'Peoria', level: 'Beginner' },
    ],
    seed: 5,
  },
  {
    participants: [
      { name: 'Hithesh Reddivari', email: 'player-66999978@example.com', phone: '5555554141', city: 'Peoria', level: 'Advanced' },
      { name: 'Prakash P', email: 'player-b09fe91a@example.com', phone: '5555552240', city: 'Peoria', level: 'Advanced' },
    ],
    seed: 6,
  },
  {
    participants: [
      { name: 'Christuraj Arockiasamy', email: 'player-beb1e1c2@example.com', phone: '5555554844', city: 'Normal', level: 'Intermediate' },
      { name: 'Abhiram Madugula', email: 'player-e6ad39da@example.com', phone: '5555558913', city: 'Bloomington', level: 'Intermediate' },
    ],
    seed: 7,
  },
  {
    participants: [
      { name: 'Gowtham Kandasamy', email: 'player-ac267c7c@example.com', phone: '5555559101', city: 'Bloomington', level: 'Intermediate' },
      { name: 'Arjun Ponnapati', email: 'player-54e52b15@example.com', phone: '5555555445', city: 'Bloomington', level: 'Intermediate' },
    ],
    seed: 8,
  },
  {
    participants: [
      { name: 'Sri Tummala', email: 'player-1610bd97@example.com', phone: '5555550893', city: 'Bloomington', level: 'Intermediate' },
      { name: 'Raja Kakani', email: 'player-1de49507@example.com', phone: '5555554502', city: 'Bloomington', level: 'Intermediate' },
    ],
    seed: 9,
  },
  {
    participants: [
      { name: 'Karthikeyan Subramanian', email: 'player-d57b484f@example.com', phone: '5555554616', city: 'Normal', level: 'Beginner' },
      { name: 'Vinothkumar Nagarajan', email: 'player-a8453b53@example.com', phone: '5555558733', city: 'Bloomington', level: 'Beginner' },
    ],
    seed: 10,
  },
  {
    participants: [
      { name: 'Anand Seenivasan', email: 'player-e0aa1595@example.com', phone: '5555551157', city: 'Bloomington', level: 'Intermediate' },
      { name: 'Hemchandran Manivannan', email: 'player-a1db6bec@example.com', phone: '5555556590', city: 'Bloomington', level: 'Intermediate' },
    ],
    seed: 11,
  },
  {
    participants: [
      { name: 'Sriraman Balakrishnan', email: 'player-af13ab69@example.com', phone: '5555551040', city: 'Bloomington', level: 'Intermediate' },
      { name: 'Kumaran Thirunavukarasu', email: 'player-7926eaa5@example.com', phone: '5555554660', city: 'Bloomington', level: 'Intermediate' },
    ],
    seed: 12,
  },
  {
    participants: [
      { name: 'Chiranjivi Aulakh', email: 'player-d3909fe3@example.com', phone: '5555555560', city: 'Bloomington', level: 'Intermediate' },
      { name: 'Ajith Ramesan', email: 'player-db94f76d@example.com', phone: '5555552849', city: 'Bloomington', level: 'Intermediate' },
    ],
    seed: 13,
  },
  {
    participants: [
      { name: 'Arun Jay', email: 'player-165f6904@example.com', phone: '5555551210', city: 'Bloomington', level: 'Intermediate' },
      { name: 'Rajkumar Murugan', email: 'player-b5beaea8@example.com', phone: '5555555334', city: 'Bloomington', level: 'Intermediate' },
    ],
    seed: 14,
  },
  {
    participants: [
      { name: 'Manoj Edward', email: 'player-742f219d@example.com', phone: '5555552147', city: 'Bloomington', level: 'Beginner' },
      { name: 'Karthik Kalairajan', email: 'player-742f219d@example.com', phone: '5555552340', city: 'Bloomington', level: 'Beginner' },
    ],
    seed: 15,
  },
  {
    participants: [
      { name: 'Rohith Kariveda', email: 'player-104a5231@example.com', phone: '5555551339', city: 'Bloomington', level: 'Intermediate' },
      { name: 'Venkatesh Prabhu', email: 'player-104a5231@example.com', phone: '5555558548', city: 'Bloomington', level: 'Intermediate' },
    ],
    seed: 16,
  },
  {
    participants: [
      { name: 'Kishore Subbarao', email: 'player-f0c3323d@example.com', phone: '5555553504', city: 'Bloomington', level: 'Intermediate' },
      { name: 'Ramchand Venkatasamy', email: 'player-daa6138e@example.com', phone: '5555551918', city: 'Bloomington', level: 'Intermediate' },
    ],
    seed: 17,
  },
  {
    participants: [
      { name: 'Vinay Patnaik', email: 'player-a0a53eec@example.com', phone: '5555554588', city: 'Bloomington', level: 'Beginner' },
      { name: 'Prem Madiraju', email: 'player-97f9a8b6@example.com', phone: '5555557235', city: 'Bloomington', level: 'Beginner' },
    ],
    seed: 18,
  },
  {
    participants: [
      { name: 'Dinesh Krishnan', email: 'player-f7966750@example.com', phone: '5555553269', city: 'Bloomington', level: 'Beginner' },
      { name: 'Siva Sankar', email: 'player-f7966750@example.com', phone: '5555558506', city: 'Bloomington', level: 'Beginner' },
    ],
    seed: 19,
  },
  {
    participants: [
      { name: 'Surendar Sekar', email: 'player-ffcb09c1@example.com', phone: '5555554233', city: 'Normal', level: 'Intermediate' },
      { name: 'Ayaskant Rout', email: 'player-4f5165a1@example.com', phone: '5555559935', city: 'Normal', level: 'Intermediate' },
    ],
    seed: 20,
  },
  {
    participants: [
      { name: 'Nirmalraj Anandan', email: 'player-f042852b@example.com', phone: '5555558162', city: 'Bloomington', level: 'Beginner' },
      { name: 'Krishna Balakrishnan', email: 'player-aece98f5@example.com', phone: '5555557686', city: 'Bloomington', level: 'Beginner' },
    ],
    seed: 21,
  },
  {
    participants: [
      { name: 'Sivakumar Srinivasulu', email: 'player-f54d848b@example.com', phone: '5555557359', city: 'Bloomington', level: 'Beginner' },
      { name: 'Vijay Sivakumar Moorthy', email: 'player-60841d44@example.com', phone: '5555552535', city: 'Bloomington', level: 'Beginner' },
    ],
    seed: 22,
  },
  {
    participants: [
      { name: 'Srikanth Marikkannu', email: 'player-fdc3177d@example.com', phone: '5555552685', city: 'Bloomington', level: 'Beginner' },
      { name: 'Mathibal Balasubramanian', email: 'player-0d726c6c@example.com', phone: '5555559516', city: 'Bloomington', level: 'Beginner' },
    ],
    seed: 23,
  },
  {
    participants: [
      { name: 'Ravi Bhushan Mishra', email: 'player-f8a95d7a@example.com', phone: '5555557038', city: 'Dunlap', level: 'Intermediate' },
      { name: 'Adinarayana Botlagunta', email: 'player-09ec49c6@example.com', phone: '5555555042', city: 'Dunlap', level: 'Intermediate' },
    ],
    seed: 24,
  },
  {
    participants: [
      { name: 'Jawaharbabu Jeyaraman', email: 'player-32c3d783@example.com', phone: '5555551410', city: 'Bloomington', level: 'Intermediate' },
      { name: 'Saikumar Ruttala', email: 'player-32c3d783@example.com', phone: '5555551410', city: 'Bloomington', level: 'Intermediate' },
    ],
    seed: 25,
  },
  {
    participants: [
      { name: 'Vishu Sadu', email: 'player-6ae1a644@example.com', phone: '5555557008', city: 'Chicago', level: 'Intermediate' },
      { name: 'Harshavardhan Modugu', email: 'player-e6969b36@example.com', phone: '5555554506', city: 'Chicago', level: 'Intermediate' },
    ],
    seed: 26,
  },
  {
    participants: [
      { name: 'Vijay Nalamothu', email: 'player-8aaf07e8@example.com', phone: '5555552142', city: 'Peoria', level: 'Intermediate' },
      { name: 'Sai Suchith Pesala', email: 'player-7a8f555b@example.com', phone: '5555557198', city: 'Peoria', level: 'Intermediate' },
    ],
    seed: 27,
  },
  {
    participants: [
      { name: 'Ravi Patel', email: 'player-cc44c855@example.com', phone: '5555553590', city: 'Bloomington', level: 'Intermediate' },
      { name: 'Puneet Dubey', email: 'player-711c4081@example.com', phone: '5555557378', city: 'Bloomington', level: 'Intermediate' },
    ],
    seed: 28,
  },
  {
    participants: [
      { name: 'Shakthi Rajendran', email: 'player-15badbc3@example.com', phone: '5555550022', city: 'Normal', level: 'Beginner' },
      { name: 'Arun Karthik', email: 'player-cba55c66@example.com', phone: '5555557589', city: 'Bloomington', level: 'Beginner' },
    ],
    seed: 29,
  },
  {
    participants: [
      { name: 'Aakash Paranjape', email: 'player-8aba3ea2@example.com', phone: '5555552552', city: 'Bloomington', level: 'Beginner' },
      { name: 'Apurva Paranjape', email: 'player-413daf6e@example.com', phone: '5555553041', city: 'Bloomington', level: 'Beginner' },
    ],
    seed: 30,
  },
  {
    participants: [
      { name: 'Harish Sekar', email: 'player-356c3321@example.com', phone: '5555555611', city: 'Bloomington', level: 'Beginner' },
      { name: 'Vinoth Rajendran', email: 'player-4aea509a@example.com', phone: '5555559578', city: 'Bloomington', level: 'Beginner' },
    ],
    seed: 31,
  },
  {
    participants: [
      { name: 'Sahaya Vinodh Thomas Benzie', email: 'player-ca004fb1@example.com', phone: '5555556587', city: 'Bloomington', level: 'Beginner' },
      { name: 'Uday Sankar', email: 'player-20cb458c@example.com', phone: '5555556118', city: 'Bloomington', level: 'Beginner' },
    ],
    seed: 32,
  },
  {
    participants: [
      { name: 'Suresh Neelam', email: 'player-5317438c@example.com', phone: '5555553789', city: 'Peoria', level: 'Beginner' },
      { name: 'Pavan Rajulapati', email: 'player-c86b9bdf@example.com', phone: '5555558255', city: 'Peoria', level: 'Beginner' },
    ],
    seed: 33,
  },
  {
    participants: [
      { name: 'Saran Maharajan', email: 'player-bae23ddf@example.com', phone: '5555559661', city: 'Normal', level: 'Beginner' },
      { name: 'Ramesh Ramachandran', email: 'player-b2fad0bd@example.com', phone: '5555555632', city: 'Bloomington', level: 'Beginner' },
    ],
    seed: 34,
  },
  {
    participants: [
      { name: 'Vishnuvardhan Venkannagari', email: 'player-3d4c3a92@example.com', phone: '5555554084', city: 'Peoria', level: 'Beginner' },
      { name: 'RLK Bharadwaj', email: 'player-1a796dc6@example.com', phone: '5555557346', city: 'Peoria', level: 'Beginner' },
    ],
    seed: 35,
  },
  {
    participants: [
      { name: 'Snehith Katkuri', email: 'player-cc62753d@example.com', phone: '5555551894', city: 'Peoria', level: 'Beginner' },
      { name: 'Nuthan Sai Mylarapu', email: 'player-4ac0ca0e@example.com', phone: '5555555108', city: 'Peoria', level: 'Beginner' },
    ],
    seed: 36,
  },
  {
    participants: [
      { name: 'Satish Rambha', email: 'player-5d7ed5ac@example.com', phone: '5555551708', city: 'Bloomington', level: 'Beginner' },
      { name: 'Bhargava Charugundla', email: 'player-f356677b@example.com', phone: '5555551021', city: 'Bloomington', level: 'Beginner' },
    ],
    seed: 37,
  },
  {
    participants: [
      { name: 'Sudheer Kumar K V', email: 'player-8dd173c8@example.com', phone: '5555551569', city: 'Bloomington', level: 'Beginner' },
      { name: 'Mahesh K', email: 'player-e610f48e@example.com', phone: '5555559187', city: 'Bloomington', level: 'Beginner' },
    ],
    seed: 38,
  },
  {
    participants: [
      { name: 'Ayyanar Chinnaraj', email: 'player-a3ac8a1a@example.com', phone: '5555558970', city: 'Bloomington', level: 'Beginner' },
      { name: 'Anand Chokkiah', email: 'player-40111e61@example.com', phone: '5555550001', city: 'Bloomington', level: 'Beginner' },
    ],
    seed: 39,
  },
] as const;

// Mixed Doubles: participants[0] = male, participants[1] = female (matches playerGenderForCategory).
// Rows where the female was listed first in the source data have been swapped here.
const TNF_2026_MIXED_DOUBLES_CORRECTIONS: ReadonlyArray<{
  participants: [RawParticipant, RawParticipant];
  seed: number;
}> = [
  {
    // Sudhan (m)[0] + Ritchel Salvador (f)[1] — shared email; resolveSeedEmail will discriminate
    participants: [
      { name: 'Sudhan Sekar', email: 'player-aeea9834@example.com', phone: '5555557667', city: 'Peoria', level: 'Intermediate' },
      { name: 'Ritchel Salvador', email: 'player-aeea9834@example.com', phone: '5555557667', city: 'Peoria', level: 'Intermediate' },
    ],
    seed: 1,
  },
  {
    // Swapped from source (Donna was listed first): Abhiram (m)[0] + Donna (f)[1]
    participants: [
      { name: 'Abhiram Madugula', email: 'player-ad90f72b@example.com', phone: '5555558913', city: 'Bloomington', level: 'Intermediate' },
      { name: 'Donna Shippy', email: 'player-8fb7ef59@example.com', phone: '5555559356', city: 'Peoria', level: 'Intermediate' },
    ],
    seed: 2,
  },
  {
    participants: [
      { name: 'Dhrumil Trivedi', email: 'player-254ebb0b@example.com', phone: '5555553132', city: 'Peoria', level: 'Advanced' },
      { name: 'Keya Gandhi', email: 'player-cfd3b508@example.com', phone: '5555558299', city: 'Peoria', level: 'Beginner' },
    ],
    seed: 3,
  },
  {
    participants: [
      { name: 'Christuraj Arockiasamy', email: 'player-beb1e1c2@example.com', phone: '5555554844', city: 'Normal', level: 'Intermediate' },
      { name: 'Levanshia Anthonysamy', email: 'player-1b1d76f8@example.com', phone: '5555556885', city: 'Normal', level: 'Intermediate' },
    ],
    seed: 4,
  },
  {
    participants: [
      { name: 'Gowtham Kandasamy', email: 'player-ac267c7c@example.com', phone: '5555559101', city: 'Bloomington', level: 'Beginner' },
      { name: 'Deepthi Rajagopal', email: 'player-315df919@example.com', phone: '5555557506', city: 'Bloomington', level: 'Beginner' },
    ],
    seed: 5,
  },
  {
    // Swapped from source (Ritika was listed first): Mahesh (m)[0] + Ritika (f)[1]
    participants: [
      { name: 'Mahesh Kandula', email: 'player-e610f48e@example.com', phone: 'Mahesh Badminton', city: 'Bloomington', level: 'Intermediate' },
      { name: 'Ritika Panthula', email: 'player-90254d34@example.com', phone: '5555558613', city: 'Bloomington', level: 'Beginner' },
    ],
    seed: 6,
  },
  {
    // Swapped from source (Nikhitha was listed first): Naresh (m)[0] + Nikhitha (f)[1]
    // Shared email; resolveSeedEmail will discriminate
    participants: [
      { name: 'Naresh Jasti', email: 'player-4967e05d@example.com', phone: '5555556859', city: "O'Fallon", level: 'Intermediate' },
      { name: 'Nikhitha Nelakuditi', email: 'player-4967e05d@example.com', phone: '5555556859', city: "O'Fallon", level: 'Intermediate' },
    ],
    seed: 7,
  },
  {
    participants: [
      { name: 'Himesh Reddivari', email: 'player-d5545264@example.com', phone: '5555550772', city: 'Peoria', level: 'Beginner' },
      { name: 'Bhavana Chadive', email: 'player-14160cb7@example.com', phone: '5555559213', city: 'Peoria', level: 'Beginner' },
    ],
    seed: 8,
  },
  {
    participants: [
      { name: 'Amit Vyas', email: 'player-b1bc8c5f@example.com', phone: '5555557983', city: 'Normal', level: 'Beginner' },
      { name: 'Smita Vyas', email: 'player-ecdea58d@example.com', phone: '5555558374', city: 'Normal', level: 'Beginner' },
    ],
    seed: 9,
  },
  {
    participants: [
      { name: 'Arun Jay', email: 'player-165f6904@example.com', phone: '5555551210', city: 'Bloomington', level: 'Intermediate' },
      { name: 'Jai Arun', email: 'player-343754d9@example.com', phone: '5555550477', city: 'Bloomington', level: 'Beginner' },
    ],
    seed: 10,
  },
  {
    // Swapped from source (Sneha was listed first): Venkatesh (m)[0] + Sneha (f)[1]
    participants: [
      { name: 'Venkatesh Prabhu Krishnasamy', email: 'player-fca83553@example.com', phone: '5555558548', city: 'Bloomington', level: 'Beginner' },
      { name: 'Sneha Sreedevi', email: 'player-669eeee3@example.com', phone: '5555552573', city: 'Bloomington', level: 'Beginner' },
    ],
    seed: 11,
  },
  {
    // Swapped from source (Devi Kumar was listed first): Arunkarthik (m)[0] + Devi Kumar (f)[1]
    participants: [
      { name: 'Arunkarthik Rajendran', email: 'player-7ffdc127@example.com', phone: '5555550198', city: 'Bloomington', level: 'Beginner' },
      { name: 'Devi Kumar', email: 'player-a16e8423@example.com', phone: '5555554657', city: 'Normal', level: 'Beginner' },
    ],
    seed: 12,
  },
  {
    participants: [
      { name: 'Shakthi Rajendran', email: 'player-15badbc3@example.com', phone: '5555550022', city: 'Normal', level: 'Beginner' },
      { name: 'Arunkarthik Rajendran', email: 'player-7ffdc127@example.com', phone: '5555550198', city: 'Bloomington', level: 'Beginner' },
    ],
    seed: 13,
  },
  {
    // Shared email; resolveSeedEmail will discriminate
    participants: [
      { name: 'Jawaharbabu Jeyaraman', email: 'player-32c3d783@example.com', phone: '5555551410', city: 'Bloomington', level: 'Intermediate' },
      { name: 'Lakshmi Balakrishnan', email: 'player-32c3d783@example.com', phone: '5555551410', city: 'Bloomington', level: 'Beginner' },
    ],
    seed: 14,
  },
  {
    participants: [
      { name: 'Nirmalraj Ananda', email: 'player-f042852b@example.com', phone: '5555558162', city: 'Bloomington', level: 'Beginner' },
      { name: 'Vinothini Nirmalraj', email: 'player-88054f0d@example.com', phone: '5555557224', city: 'Bloomington', level: 'Beginner' },
    ],
    seed: 15,
  },
  {
    // Shared email; resolveSeedEmail will discriminate
    participants: [
      { name: 'Sunil Nair', email: 'player-1c2babbd@example.com', phone: '5555551274', city: 'Bloomington', level: 'Beginner' },
      { name: 'Priyanka Nair', email: 'player-1c2babbd@example.com', phone: '5555557137', city: 'Bloomington', level: 'Beginner' },
    ],
    seed: 16,
  },
] as const;

const CATEGORY_CONFIGS: readonly CategorySeedConfig[] = [
  {
    key: 'MS',
    name: "Men's Singles",
    type: 'singles',
    gender: 'men',
    format: 'pool_to_elimination',
    selectColumn: 4,
    dataStartColumn: 10,
  },
  {
    key: 'MD',
    name: "Men's Doubles",
    type: 'doubles',
    gender: 'men',
    format: 'pool_to_elimination',
    selectColumn: 5,
    dataStartColumn: 15,
  },
  {
    key: 'WD',
    name: "Women's Doubles",
    type: 'doubles',
    gender: 'women',
    format: 'pool_to_elimination',
    selectColumn: 6,
    dataStartColumn: 25,
  },
  {
    key: 'MXD',
    name: 'Mixed Doubles',
    type: 'mixed_doubles',
    gender: 'mixed',
    format: 'pool_to_elimination',
    selectColumn: 7,
    dataStartColumn: 35,
  },
  {
    key: 'YD',
    name: 'Youth Doubles',
    type: 'doubles',
    gender: 'open',
    format: 'pool_to_elimination',
    selectColumn: 8,
    dataStartColumn: 45,
  },
  {
    key: 'KD',
    name: 'Kids Doubles',
    type: 'doubles',
    gender: 'open',
    format: 'pool_to_elimination',
    selectColumn: 9,
    dataStartColumn: 55,
  },
] as const;

const cleanCell = (value: unknown): string => String(value ?? '').replace(/\s+/g, ' ').trim();

const slugify = (value: string): string =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '.')
    .replace(/(^\.)|(\.$)/g, '')
    .replace(/\.+/g, '.');

const simpleHash = (value: string): string => {
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 31 + value.charCodeAt(index)) >>> 0;
  }

  return hash.toString(36);
};

const toSkillLevel = (level: string): number => {
  const normalized = level.toLowerCase();
  if (normalized.includes('advanced')) return 8;
  if (normalized.includes('intermediate')) return 5;
  return 1;
};

const hasSelection = (row: unknown[], column: number): boolean => cleanCell(row[column]) !== '';

const readParticipant = (row: unknown[], startColumn: number): RawParticipant => ({
  name: cleanCell(row[startColumn]),
  email: cleanCell(row[startColumn + 1]),
  phone: cleanCell(row[startColumn + 2]),
  city: cleanCell(row[startColumn + 3]),
  level: cleanCell(row[startColumn + 4]),
});

const participantIdentityKey = (participant: SeedParticipant): string =>
  participant.seedEmail.toLowerCase();

const registrationIdentityKey = (registration: ParsedRegistration): string => {
  if (registration.participants.length === 1) {
    return `${registration.categoryKey}|${participantIdentityKey(registration.participants[0])}`;
  }

  const teamKey = registration.participants
    .map(participantIdentityKey)
    .sort()
    .join('|');

  return `${registration.categoryKey}|${teamKey}`;
};

const resolveSeedEmail = (
  participant: RawParticipant,
  emailNameMap: Map<string, Set<string>>,
): string => {
  const normalizedEmail = participant.email.toLowerCase();
  const normalizedName = participant.name.toLowerCase();
  const namesForEmail = normalizedEmail ? emailNameMap.get(normalizedEmail) : null;

  if (
    normalizedEmail &&
    namesForEmail &&
    namesForEmail.size === 1
  ) {
    return normalizedEmail;
  }

  const slug = slugify(participant.name || 'player');
  const discriminatorSource = normalizedEmail || participant.phone || participant.city || participant.level || 'seed';
  const discriminator = simpleHash(`${normalizedName}|${discriminatorSource.toLowerCase()}`);

  return `${slug}.${discriminator}@import.courtmastr.local`;
};

const buildAuthoritativeWomenDoublesRegistrations = (): RawRegistration[] =>
  TNF_2026_WOMENS_DOUBLES_CORRECTIONS.map((entry) => ({
    categoryKey: 'WD',
    participants: [...entry.participants],
    entryId: `wd-manual-${entry.seed}`,
    seed: entry.seed,
  }));

const buildAuthoritativeMensDoublesRegistrations = (): RawRegistration[] =>
  TNF_2026_MENS_DOUBLES_CORRECTIONS.map((entry) => ({
    categoryKey: 'MD',
    participants: [...entry.participants],
    entryId: `md-manual-${entry.seed}`,
    seed: entry.seed,
  }));

const buildAuthoritativeMixedDoublesRegistrations = (): RawRegistration[] =>
  TNF_2026_MIXED_DOUBLES_CORRECTIONS.map((entry) => ({
    categoryKey: 'MXD',
    participants: [...entry.participants],
    entryId: `mxd-manual-${entry.seed}`,
    seed: entry.seed,
  }));

const extractRawRegistrations = (rows: unknown[][]): RawRegistration[] => {
  const registrations: RawRegistration[] = [];

  for (const row of rows) {
    const entryId = cleanCell(row[73]);

    if (hasSelection(row, 4)) {
      const singlesPrimary = readParticipant(row, 10);
      const singlesFallback = readParticipant(row, 15);
      const singlesParticipant = singlesPrimary.name ? singlesPrimary : singlesFallback;

      if (singlesParticipant.name) {
        registrations.push({
          categoryKey: 'MS',
          participants: [singlesParticipant],
          entryId,
          seed: null,
        });
      }
    }

    for (const config of CATEGORY_CONFIGS) {
      if (config.key === 'MS' || !hasSelection(row, config.selectColumn)) {
        continue;
      }

      const playerOne = readParticipant(row, config.dataStartColumn);
      const playerTwo = readParticipant(row, config.dataStartColumn + 5);

      if (!playerOne.name || !playerTwo.name) {
        continue;
      }

      registrations.push({
        categoryKey: config.key,
        participants: [playerOne, playerTwo],
        entryId,
        seed: null,
      });
    }
  }

  return registrations;
};

export const parseTNF2026Workbook = (workbookPath: string): {
  registrations: ParsedRegistration[];
  duplicatesDropped: number;
} => {
  const workbook = XLSX.readFile(workbookPath);
  const [sheetName] = workbook.SheetNames;
  if (!sheetName) {
    throw new Error('Workbook does not contain any sheets');
  }

  const rows = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], {
    header: 1,
    blankrows: false,
    defval: '',
  }) as unknown[][];

  const workbookRegistrations = extractRawRegistrations(rows.slice(1));
  const rawRegistrations = [
    ...workbookRegistrations.filter(
      (registration) =>
        registration.categoryKey !== 'WD' &&
        registration.categoryKey !== 'MD' &&
        registration.categoryKey !== 'MXD',
    ),
    ...buildAuthoritativeWomenDoublesRegistrations(),
    ...buildAuthoritativeMensDoublesRegistrations(),
    ...buildAuthoritativeMixedDoublesRegistrations(),
  ];
  const emailNameMap = new Map<string, Set<string>>();

  for (const registration of rawRegistrations) {
    for (const participant of registration.participants) {
      const normalizedEmail = participant.email.toLowerCase();
      if (!normalizedEmail) {
        continue;
      }

      const knownNames = emailNameMap.get(normalizedEmail) ?? new Set<string>();
      knownNames.add(participant.name.toLowerCase());
      emailNameMap.set(normalizedEmail, knownNames);
    }
  }

  const deduped = new Map<string, ParsedRegistration>();

  for (const registration of rawRegistrations) {
    const participants = registration.participants.map((participant) => ({
      ...participant,
      seedEmail: resolveSeedEmail(participant, emailNameMap),
    }));
    const parsedRegistration: ParsedRegistration = {
      categoryKey: registration.categoryKey,
      participants,
      entryId: registration.entryId,
      seed: registration.seed,
    };
    const key = registrationIdentityKey(parsedRegistration);

    if (!deduped.has(key)) {
      deduped.set(key, parsedRegistration);
    }
  }

  return {
    registrations: [...deduped.values()],
    duplicatesDropped: rawRegistrations.length - deduped.size,
  };
};

const playerGenderForCategory = (
  categoryKey: string,
  participantIndex: number,
): PlayerGender => {
  if (categoryKey === 'WD') {
    return 'female';
  }

  if (categoryKey === 'MXD') {
    return participantIndex === 0 ? 'male' : 'female';
  }

  return 'male';
};

const findCategoryByKey = (
  categorySnapshots: Array<{ id: string; name: string }>,
  categoryKey: string,
): CategoryInfo => {
  const configEntry = CATEGORY_CONFIGS.find((entry) => entry.key === categoryKey);
  if (!configEntry) {
    throw new Error(`Unknown category key: ${categoryKey}`);
  }

  const category = categorySnapshots.find((entry) => entry.name === configEntry.name);
  if (!category) {
    throw new Error(`Missing category mapping for ${categoryKey}`);
  }

  return {
    id: category.id,
    key: categoryKey,
    name: configEntry.name,
  };
};

const createPlayerResolver = (
  db: Firestore,
  tournamentId: string,
): ((participant: SeedParticipant, gender: PlayerGender) => Promise<string>) => {
  const playerIdCache = new Map<string, string>();
  const emailIdCache = new Map<string, string>();

  return async (
    participant: SeedParticipant,
    gender: PlayerGender,
  ): Promise<string> => {
    const cacheKey = participant.seedEmail.toLowerCase();
    const cached = playerIdCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    const nameParts = participant.name.split(' ').filter(Boolean);
    const firstName = nameParts.shift() ?? participant.name;
    const lastName = nameParts.join(' ') || '-';
    const globalPlayerId = await seedGlobalPlayer(
      db,
      tournamentId,
      {
        firstName,
        lastName,
        email: participant.seedEmail,
        phone: participant.phone || '555-0000',
        gender,
        skillLevel: toSkillLevel(participant.level),
      },
      emailIdCache,
    );

    playerIdCache.set(cacheKey, globalPlayerId);
    return globalPlayerId;
  };
};

const writeRegistration = async (
  db: Firestore,
  tournamentId: string,
  category: CategoryInfo,
  registration: ParsedRegistration,
  adminId: string,
  getOrCreatePlayer: (participant: SeedParticipant, gender: PlayerGender) => Promise<string>,
  existingRegistrationId?: string,
): Promise<void> => {
  const playerOneId = await getOrCreatePlayer(
    registration.participants[0],
    playerGenderForCategory(registration.categoryKey, 0),
  );

  const registrationPayload = {
    tournamentId,
    categoryId: category.id,
    status: 'approved',
    isCheckedIn: false,
    paymentStatus: 'paid',
    registeredBy: adminId,
    registeredAt: serverTimestamp(),
    approvedAt: serverTimestamp(),
    approvedBy: adminId,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    seed: registration.seed,
  };

  if (registration.participants.length === 1) {
    const payload = {
      ...registrationPayload,
      participantType: 'player',
      playerId: playerOneId,
    };

    if (existingRegistrationId) {
      await setDoc(
        doc(db, 'tournaments', tournamentId, 'registrations', existingRegistrationId),
        payload,
        { merge: true },
      );
      return;
    }

    await addDoc(collection(db, 'tournaments', tournamentId, 'registrations'), payload);
    return;
  }

  const playerTwoId = await getOrCreatePlayer(
    registration.participants[1],
    playerGenderForCategory(registration.categoryKey, 1),
  );
  const teamName = `${registration.participants[0].name} / ${registration.participants[1].name}`;
  const payload = {
    ...registrationPayload,
    participantType: 'team',
    playerId: playerOneId,
    partnerPlayerId: playerTwoId,
    teamName,
  };

  if (existingRegistrationId) {
    await setDoc(
      doc(db, 'tournaments', tournamentId, 'registrations', existingRegistrationId),
      payload,
      { merge: true },
    );
    return;
  }

  await addDoc(collection(db, 'tournaments', tournamentId, 'registrations'), payload);
};

const clearCategoryBracketData = async (
  db: Firestore,
  tournamentId: string,
  categoryId: string,
): Promise<void> => {
  const subcollections = ['stage', 'participant', 'match', 'match_scores'];
  let deletedTotal = 0;

  for (const sub of subcollections) {
    const snap = await getDocs(
      collection(db, 'tournaments', tournamentId, 'categories', categoryId, sub),
    );
    for (const docSnap of snap.docs) {
      await deleteDoc(docSnap.ref);
      deletedTotal++;
    }
  }

  await updateDoc(doc(db, 'tournaments', tournamentId, 'categories', categoryId), {
    status: 'registration',
    updatedAt: serverTimestamp(),
  });

  console.log(`  [force] Cleared ${deletedTotal} bracket docs, reset category status to 'registration'`);
};

export const repairExistingWomenDoublesRegistrations = async (
  db: Firestore,
  tournamentId: string,
  adminId: string,
  force = false,
): Promise<void> => {
  // Build authoritative WD ParsedRegistrations directly from corrections constant.
  // All WD teams carry real emails, so seedEmail is the normalised email.
  const wdRegistrations: ParsedRegistration[] = buildAuthoritativeWomenDoublesRegistrations().map(
    (raw) => ({
      ...raw,
      participants: raw.participants.map((p) => ({
        ...p,
        seedEmail: p.email.toLowerCase(),
      })),
    }),
  );

  const categorySnapshots = await getDocs(collection(db, 'tournaments', tournamentId, 'categories'));
  const womenDoublesCategory = findCategoryByKey(
    categorySnapshots.docs.map((snapshot) => ({
      id: snapshot.id,
      name: String(snapshot.data().name ?? ''),
    })),
    'WD',
  );
  const womenDoublesCategoryDoc = categorySnapshots.docs.find(
    (snapshot) => snapshot.id === womenDoublesCategory.id,
  );
  const stageSnapshot = await getDocs(
    collection(db, 'tournaments', tournamentId, 'categories', womenDoublesCategory.id, 'stage'),
  );
  const participantSnapshot = await getDocs(
    collection(db, 'tournaments', tournamentId, 'categories', womenDoublesCategory.id, 'participant'),
  );

  if (!womenDoublesCategoryDoc) {
    throw new Error(`Missing Women's Doubles category document for tournament ${tournamentId}`);
  }

  if (stageSnapshot.size > 0 || participantSnapshot.size > 0) {
    if (!force) {
      throw new Error(
        [
          "Women's Doubles already has generated bracket data.",
          `Tournament ${tournamentId} category ${womenDoublesCategory.id} is ${String(womenDoublesCategoryDoc.data().status ?? 'unknown')}.`,
          'The source seed is fixed, but adding/replacing teams in this live category now needs a bracket-level decision before automation can continue.',
        ].join(' '),
      );
    }
    await clearCategoryBracketData(db, tournamentId, womenDoublesCategory.id);
  }

  const existingRegistrations = await getDocs(
    query(
      collection(db, 'tournaments', tournamentId, 'registrations'),
      where('categoryId', '==', womenDoublesCategory.id),
    ),
  );

  for (const existingRegistration of existingRegistrations.docs) {
    await deleteDoc(existingRegistration.ref);
  }

  const getOrCreatePlayer = createPlayerResolver(db, tournamentId);
  for (const registration of wdRegistrations) {
    await writeRegistration(
      db,
      tournamentId,
      womenDoublesCategory,
      registration,
      adminId,
      getOrCreatePlayer,
    );
  }

  console.log(
    `  Rebuilt Women's Doubles registrations for existing tournament (${existingRegistrations.size} -> ${wdRegistrations.length})`,
  );
};

export const repairExistingMensDoublesRegistrations = async (
  db: Firestore,
  tournamentId: string,
  adminId: string,
  force = false,
): Promise<void> => {
  // Build authoritative MD ParsedRegistrations from corrections constant.
  // Some partners share the primary player's email — build the emailNameMap so
  // resolveSeedEmail can generate discriminated seed emails for those cases.
  const rawMd = buildAuthoritativeMensDoublesRegistrations();
  const emailNameMap = new Map<string, Set<string>>();
  for (const reg of rawMd) {
    for (const p of reg.participants) {
      const email = p.email.toLowerCase();
      if (!email) continue;
      const names = emailNameMap.get(email) ?? new Set<string>();
      names.add(p.name.toLowerCase());
      emailNameMap.set(email, names);
    }
  }
  const mdRegistrations: ParsedRegistration[] = rawMd.map((raw) => ({
    ...raw,
    participants: raw.participants.map((p) => ({
      ...p,
      seedEmail: resolveSeedEmail(p, emailNameMap),
    })),
  }));

  const categorySnapshots = await getDocs(collection(db, 'tournaments', tournamentId, 'categories'));
  const mensDoublesCategory = findCategoryByKey(
    categorySnapshots.docs.map((snapshot) => ({
      id: snapshot.id,
      name: String(snapshot.data().name ?? ''),
    })),
    'MD',
  );
  const mensDoublesCategoryDoc = categorySnapshots.docs.find(
    (snapshot) => snapshot.id === mensDoublesCategory.id,
  );
  const stageSnapshot = await getDocs(
    collection(db, 'tournaments', tournamentId, 'categories', mensDoublesCategory.id, 'stage'),
  );
  const participantSnapshot = await getDocs(
    collection(db, 'tournaments', tournamentId, 'categories', mensDoublesCategory.id, 'participant'),
  );

  if (!mensDoublesCategoryDoc) {
    throw new Error(`Missing Men's Doubles category document for tournament ${tournamentId}`);
  }

  if (stageSnapshot.size > 0 || participantSnapshot.size > 0) {
    if (!force) {
      throw new Error(
        [
          "Men's Doubles already has generated bracket data.",
          `Tournament ${tournamentId} category ${mensDoublesCategory.id} is ${String(mensDoublesCategoryDoc.data().status ?? 'unknown')}.`,
          "Use force=true to clear bracket data and rebuild from the authoritative roster.",
        ].join(' '),
      );
    }
    await clearCategoryBracketData(db, tournamentId, mensDoublesCategory.id);
  }

  const existingRegistrations = await getDocs(
    query(
      collection(db, 'tournaments', tournamentId, 'registrations'),
      where('categoryId', '==', mensDoublesCategory.id),
    ),
  );

  for (const existingRegistration of existingRegistrations.docs) {
    await deleteDoc(existingRegistration.ref);
  }

  const getOrCreatePlayer = createPlayerResolver(db, tournamentId);
  for (const registration of mdRegistrations) {
    await writeRegistration(
      db,
      tournamentId,
      mensDoublesCategory,
      registration,
      adminId,
      getOrCreatePlayer,
    );
  }

  console.log(
    `  Rebuilt Men's Doubles registrations for existing tournament (${existingRegistrations.size} -> ${mdRegistrations.length})`,
  );
};

export const repairExistingMixedDoublesRegistrations = async (
  db: Firestore,
  tournamentId: string,
  adminId: string,
  force = false,
): Promise<void> => {
  // Build authoritative MXD ParsedRegistrations from corrections constant.
  // Participants[0] = male, participants[1] = female (matches playerGenderForCategory).
  // Some teams share an email — resolveSeedEmail generates discriminated seed emails for them.
  const rawMxd = buildAuthoritativeMixedDoublesRegistrations();
  const emailNameMap = new Map<string, Set<string>>();
  for (const reg of rawMxd) {
    for (const p of reg.participants) {
      const email = p.email.toLowerCase();
      if (!email) continue;
      const names = emailNameMap.get(email) ?? new Set<string>();
      names.add(p.name.toLowerCase());
      emailNameMap.set(email, names);
    }
  }
  const mxdRegistrations: ParsedRegistration[] = rawMxd.map((raw) => ({
    ...raw,
    participants: raw.participants.map((p) => ({
      ...p,
      seedEmail: resolveSeedEmail(p, emailNameMap),
    })),
  }));

  const categorySnapshots = await getDocs(collection(db, 'tournaments', tournamentId, 'categories'));
  const mixedDoublesCategory = findCategoryByKey(
    categorySnapshots.docs.map((snapshot) => ({
      id: snapshot.id,
      name: String(snapshot.data().name ?? ''),
    })),
    'MXD',
  );
  const mixedDoublesCategoryDoc = categorySnapshots.docs.find(
    (snapshot) => snapshot.id === mixedDoublesCategory.id,
  );
  const stageSnapshot = await getDocs(
    collection(db, 'tournaments', tournamentId, 'categories', mixedDoublesCategory.id, 'stage'),
  );
  const participantSnapshot = await getDocs(
    collection(db, 'tournaments', tournamentId, 'categories', mixedDoublesCategory.id, 'participant'),
  );

  if (!mixedDoublesCategoryDoc) {
    throw new Error(`Missing Mixed Doubles category document for tournament ${tournamentId}`);
  }

  if (stageSnapshot.size > 0 || participantSnapshot.size > 0) {
    if (!force) {
      throw new Error(
        [
          'Mixed Doubles already has generated bracket data.',
          `Tournament ${tournamentId} category ${mixedDoublesCategory.id} is ${String(mixedDoublesCategoryDoc.data().status ?? 'unknown')}.`,
          'Use force=true to clear bracket data and rebuild from the authoritative roster.',
        ].join(' '),
      );
    }
    await clearCategoryBracketData(db, tournamentId, mixedDoublesCategory.id);
  }

  const existingRegistrations = await getDocs(
    query(
      collection(db, 'tournaments', tournamentId, 'registrations'),
      where('categoryId', '==', mixedDoublesCategory.id),
    ),
  );

  for (const existingRegistration of existingRegistrations.docs) {
    await deleteDoc(existingRegistration.ref);
  }

  const getOrCreatePlayer = createPlayerResolver(db, tournamentId);
  for (const registration of mxdRegistrations) {
    await writeRegistration(
      db,
      tournamentId,
      mixedDoublesCategory,
      registration,
      adminId,
      getOrCreatePlayer,
    );
  }

  console.log(
    `  Rebuilt Mixed Doubles registrations for existing tournament (${existingRegistrations.size} -> ${mxdRegistrations.length})`,
  );
};

export async function runTNF2026Seed(config: TNF2026SeedConfig): Promise<string> {
  const { db, adminId, orgId } = config;
  const tournamentName = config.tournamentName ?? TNF_2026_TOURNAMENT_NAME;
  const startDateOffset = config.startDateOffset ?? 14;
  const workbookPath = config.workbookPath ?? path.resolve(process.cwd(), TNF_2026_WORKBOOK_FILENAME);
  const organizerIds = [...new Set([adminId, ...(config.organizerIds ?? [])])];
  const parsedWorkbook = parseTNF2026Workbook(workbookPath);

  const existingTournamentSnapshot = await getDocs(
    query(
      collection(db, 'tournaments'),
      where('name', '==', tournamentName),
      ...(orgId ? [where('orgId', '==', orgId)] : []),
    ),
  );

  if (!existingTournamentSnapshot.empty) {
    const existingDoc = existingTournamentSnapshot.docs[0];
    const existingId = existingDoc.id;
    const existingOrganizerIds = Array.isArray(existingDoc.data().organizerIds)
      ? (existingDoc.data().organizerIds as string[])
      : [];
    const mergedOrganizerIds = [...new Set([...existingOrganizerIds, ...organizerIds])];

    if (
      mergedOrganizerIds.length !== existingOrganizerIds.length ||
      (orgId && existingDoc.data().orgId !== orgId)
    ) {
      await updateDoc(existingDoc.ref, {
        organizerIds: mergedOrganizerIds,
        ...(orgId ? { orgId } : {}),
        updatedAt: serverTimestamp(),
      });
      console.log(`  Updated tournament access: ${existingId}`);
    }

    console.log(`  Found existing tournament: ${existingId}`);
    await repairExistingWomenDoublesRegistrations(db, existingId, adminId);
    await repairExistingMensDoublesRegistrations(db, existingId, adminId);
    await repairExistingMixedDoublesRegistrations(db, existingId, adminId);
    return existingId;
  }

  const startDate = config.startDate ? new Date(config.startDate) : (() => {
    const d = new Date();
    d.setDate(d.getDate() + startDateOffset);
    d.setHours(9, 0, 0, 0);
    return d;
  })();

  console.log('\n[1] Creating Tournament...');
  const tournamentRef = await addDoc(collection(db, 'tournaments'), {
    name: tournamentName,
    description: 'TNF USA - Central Illinois Chapter badminton tournament',
    sport: 'badminton',
    format: 'single_elimination',
    status: 'registration',
    state: 'REG_OPEN',
    location: 'Central Illinois',
    startDate: Timestamp.fromDate(startDate),
    endDate: Timestamp.fromDate(new Date(startDate.getTime() + 32 * 60 * 60 * 1000)),
    registrationDeadline: Timestamp.fromDate(new Date()),
    maxParticipants: 250,
    settings: {
      minRestTimeMinutes: 5,
      matchDurationMinutes: 15,
      allowSelfRegistration: false,
      requireApproval: false,
      gamesPerMatch: 3,
      pointsToWin: 21,
      mustWinBy: 2,
      maxPoints: 30,
    },
    ...(orgId ? { orgId } : {}),
    createdBy: adminId,
    organizerIds,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  const tournamentId = tournamentRef.id;
  console.log(`  Created tournament: ${tournamentId}`);

  console.log('\n[2] Creating Categories...');
  const categories: Record<string, CategoryInfo> = {};
  for (const configEntry of CATEGORY_CONFIGS) {
    const categoryRef = await addDoc(collection(db, 'tournaments', tournamentId, 'categories'), {
      tournamentId,
      name: configEntry.name,
      type: configEntry.type,
      gender: configEntry.gender,
      ageGroup: 'open',
      format: configEntry.format ?? 'single_elimination',
      status: 'registration',
      seedingEnabled: true,
      maxParticipants: 64,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    categories[configEntry.key] = {
      id: categoryRef.id,
      key: configEntry.key,
      name: configEntry.name,
    };
    console.log(`  Created category: ${configEntry.name} (${categoryRef.id})`);
  }

  console.log('\n[3] Creating Courts...');
  const courtIds: string[] = [];
  for (let courtNumber = 1; courtNumber <= 5; courtNumber += 1) {
    const courtRef = await addDoc(collection(db, 'tournaments', tournamentId, 'courts'), {
      tournamentId,
      name: `Court ${courtNumber}`,
      number: courtNumber,
      status: 'available',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    courtIds.push(courtRef.id);
  }
  console.log('  Created 5 courts');

  console.log('\n[4] Creating Players and Registrations...');
  const getOrCreatePlayer = createPlayerResolver(db, tournamentId);
  const registrationCounts = new Map<string, number>();
  const importedPlayers = new Set<string>();

  for (const registration of parsedWorkbook.registrations) {
    const category = categories[registration.categoryKey];
    if (!category) {
      throw new Error(`Missing category mapping for ${registration.categoryKey}`);
    }

    for (const participant of registration.participants) {
      importedPlayers.add(participant.seedEmail.toLowerCase());
    }

    await writeRegistration(
      db,
      tournamentId,
      category,
      registration,
      adminId,
      getOrCreatePlayer,
    );

    registrationCounts.set(
      registration.categoryKey,
      (registrationCounts.get(registration.categoryKey) ?? 0) + 1,
    );
  }

  console.log(`  Imported ${importedPlayers.size} unique players`);
  console.log(`  Imported ${parsedWorkbook.registrations.length} registrations`);
  console.log(`  Dropped ${parsedWorkbook.duplicatesDropped} duplicate registration rows`);

  for (const configEntry of CATEGORY_CONFIGS) {
    console.log(
      `  ${configEntry.name}: ${registrationCounts.get(configEntry.key) ?? 0} registrations`,
    );
  }

  // ── Step [5]: Generate brackets (pool_to_elimination, ~4 per pool) ──────────
  console.log('\n[5] Generating brackets...');
  const regsSnap = await getDocs(collection(db, 'tournaments', tournamentId, 'registrations'));
  const regsByCategoryId = new Map<string, { id: string; seed: number | null; playerId?: string; partnerPlayerId?: string }[]>();
  for (const regDoc of regsSnap.docs) {
    const data = regDoc.data();
    const catId = data.categoryId as string;
    if (!regsByCategoryId.has(catId)) regsByCategoryId.set(catId, []);
    regsByCategoryId.get(catId)!.push({
      id: regDoc.id,
      seed: typeof data.seed === 'number' ? data.seed : null,
      playerId: data.playerId as string | undefined,
      partnerPlayerId: data.partnerPlayerId as string | undefined,
    });
  }

  const bracketCategoryKeys = ['MS', 'WD', 'MD', 'MXD', 'YD', 'KD'] as const;
  for (const catKey of bracketCategoryKeys) {
    const cat = categories[catKey];
    if (!cat) continue;
    const regs = regsByCategoryId.get(cat.id) ?? [];
    if (regs.length < 2) { console.log(`  Skipped ${cat.name} (< 2 registrations)`); continue; }

    const configEntry = CATEGORY_CONFIGS.find((c) => c.key === catKey)!;
    const format = configEntry.format ?? 'pool_to_elimination';
    const poolCount = Math.max(1, Math.ceil(regs.length / 4));

    await clearCategoryBracketData(db, tournamentId, cat.id);
    const storage = new ClientFirestoreStorage(db, `tournaments/${tournamentId}/categories/${cat.id}`);
    const manager = new BracketsManager(storage);

    // Sort by seed, then insert participants
    const sorted = [...regs].sort((a, b) => (a.seed ?? 999) - (b.seed ?? 999));
    const participants = sorted.map((r, i) => ({ id: i + 1, tournament_id: cat.id, name: r.id }));
    await storage.insert('participant', participants);

    const stage = await manager.create.stage({
      tournamentId: cat.id,
      name: `${cat.name} - Pool Play`,
      type: 'round_robin',
      seedingIds: participants.map((_, i) => i + 1),
      settings: {
        seedOrdering: ['groups.effort_balanced'],
        groupCount: poolCount,
      },
    });

    const stageId = Number((stage as { id?: number | string }).id);
    await setDoc(doc(db, 'tournaments', tournamentId, 'categories', cat.id), {
      status: 'active',
      format,
      stageId,
      poolStageId: stageId,
      eliminationStageId: null,
      poolPhase: 'pool',
      poolGroupCount: poolCount,
      poolQualifiersPerGroup: 2,
      poolQualifiedRegistrationIds: [],
      bracketGeneratedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    }, { merge: true });

    console.log(`  ${cat.name}: ${regs.length} teams → ${poolCount} pools`);
  }

  // ── Step [6]: Schedule pool matches ─────────────────────────────────────────
  console.log('\n[6] Scheduling pool matches...');
  const MATCH_MINUTES = 15;
  const BUFFER_MINUTES = 5;
  const SLOT_MS = (MATCH_MINUTES + BUFFER_MINUTES) * 60_000;

  // startDate is set to 9:00 AM for the tournament day — reuse that day
  const msStart = new Date(startDate); msStart.setHours(8, 30, 0, 0);
  const wdStart = new Date(startDate); wdStart.setHours(8, 30, 0, 0);
  const mdStart = new Date(startDate); mdStart.setHours(11, 30, 0, 0);

  // Court assignment: WD → courts 1-3 (idx 0-2), MS → courts 4-5 (idx 3-4), MD → all 5
  const wdCourts = courtIds.slice(0, 3);
  const msCourts = courtIds.slice(3, 5);
  const mdCourts = courtIds;

  async function scheduleCategory(categoryId: string, startAt: Date, courts: string[]): Promise<number> {
    const storage = new ClientFirestoreStorage(db, `tournaments/${tournamentId}/categories/${categoryId}`);
    const rawMatches = await storage.select<StoredMatch>('match');
    const rawParticipants = await storage.select<StoredParticipant>('participant');

    const allMatches = (Array.isArray(rawMatches) ? rawMatches : rawMatches ? [rawMatches] : [])
      .filter((m) => m.opponent1?.id != null && m.opponent2?.id != null)
      .sort((a, b) => (a.group_id ?? 0) - (b.group_id ?? 0) || (a.round_id ?? 0) - (b.round_id ?? 0) || (a.number ?? 0) - (b.number ?? 0));

    const participants = (Array.isArray(rawParticipants) ? rawParticipants : rawParticipants ? [rawParticipants] : []);
    const regById = new Map<number, string>(participants.map((p) => [Number(p.id), String(p.name)]));

    const courtFree = courts.map(() => startAt.getTime());
    let count = 0;

    for (const match of allMatches) {
      const p1 = regById.get(Number(match.opponent1?.id));
      const p2 = regById.get(Number(match.opponent2?.id));
      if (!p1 || !p2) continue;

      const earliest = courtFree.indexOf(Math.min(...courtFree));
      const matchStart = new Date(courtFree[earliest]);
      const matchEnd = new Date(matchStart.getTime() + MATCH_MINUTES * 60_000);
      courtFree[earliest] += SLOT_MS;

      await setDoc(
        doc(db, 'tournaments', tournamentId, 'categories', categoryId, 'match_scores', String(match.id)),
        {
          tournamentId,
          categoryId,
          participant1Id: p1,
          participant2Id: p2,
          status: 'scheduled',
          courtId: courts[earliest],
          scheduledTime: Timestamp.fromDate(matchStart),
          plannedStartAt: Timestamp.fromDate(matchStart),
          plannedEndAt: Timestamp.fromDate(matchEnd),
          scheduleStatus: 'published',
          publishedAt: serverTimestamp(),
          publishedBy: adminId,
          scores: [],
          updatedAt: serverTimestamp(),
        },
        { merge: true },
      );
      count++;
    }
    return count;
  }

  // MXD / YD / KD share all 5 courts, staggered after MD
  const mxdStart = new Date(startDate); mxdStart.setHours(8, 30, 0, 0);
  const ydStart  = new Date(startDate); ydStart.setHours(8, 30, 0, 0);
  const kdStart  = new Date(startDate); kdStart.setHours(11, 30, 0, 0);

  const msCount  = await scheduleCategory(categories['MS'].id,  msStart,  msCourts);
  const wdCount  = await scheduleCategory(categories['WD'].id,  wdStart,  wdCourts);
  const mdCount  = await scheduleCategory(categories['MD'].id,  mdStart,  mdCourts);
  const mxdCount = await scheduleCategory(categories['MXD'].id, mxdStart, mdCourts);
  const ydCount  = await scheduleCategory(categories['YD'].id,  ydStart,  mdCourts);
  const kdCount  = await scheduleCategory(categories['KD'].id,  kdStart,  mdCourts);

  console.log(`  MS:  ${msCount}  matches on courts 4-5   from 8:30 AM`);
  console.log(`  WD:  ${wdCount}  matches on courts 1-3   from 8:30 AM`);
  console.log(`  MD:  ${mdCount}  matches on all courts   from 11:30 AM`);
  console.log(`  MXD: ${mxdCount} matches on all courts   from 8:30 AM`);
  console.log(`  YD:  ${ydCount}  matches on all courts   from 8:30 AM`);
  console.log(`  KD:  ${kdCount}  matches on all courts   from 11:30 AM`);

  return tournamentId;
}
