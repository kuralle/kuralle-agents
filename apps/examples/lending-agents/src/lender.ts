/** The fictional lender in these examples. Replace it with your own details before you deploy. */
export const lender = {
  name: 'Nimbus Finance',
  assistantName: 'Asha',
  grievanceOfficer: {
    name: 'Meera Nair',
    email: 'grievance@nimbusfinance.example',
    phone: '1800-000-0000',
    address: '4th Floor, Lotus House, Andheri East, Mumbai 400069',
  },
} as const;

const officer = lender.grievanceOfficer;

/** Recovery messages must name the grievance officer, so code attaches this and the model never writes it. */
export const grievanceFooter = `${lender.name}. Grievance officer / शिकायत अधिकारी: ${officer.name}, ${officer.phone}, ${officer.email}, ${officer.address}. This chat is recorded. / यह बातचीत रिकॉर्ड की जाती है।`;
